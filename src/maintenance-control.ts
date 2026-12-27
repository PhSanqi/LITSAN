import { timed } from "./card-timing.js";
import { resolveEffectiveStatus } from "./effective-status.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MaintenanceCard, MaintenanceCardSet, MaintenanceLogEntry, MaintenanceRejectCode, L2ChunkAnswer, L2ChunkEvent, L2ChunkInput, MaintenanceReadonly, ClientProfile, MaintenanceCardKind, MaintenanceOfferTurn, MaintenanceOffer, MaintenanceApplyPorts, GapCheckInput, MaintenanceConfig } from "./contracts/maintenance.js";
import type { MemoryVisualizationPayload } from "./contracts/project-map.js";
import type { ArchitectureCognitiveMap } from "./contracts/project-model.js";
import type { DistillationJob } from "./contracts/distillation.js";
import type { TurnSessionWriter } from "./core/ports/memory.js";
import { canonicalLayerTitle } from "./core/lifecycle/evidence-refs.js";
import { withMaintenanceStore, readMaintenanceStore, readMaintenanceLog, readMaintenanceOfferState, type MaintenanceStore, getMaintenanceConfig, withMaintenanceOfferState, generationKey, markMaintenanceDirty, appendMaintenanceLog } from "./maintenance-store.js";
import { listCaptureEvents } from "./capture.js";
import { cadenceAllowance, cadenceSummary, sourceDemand, compareL2Completion, DEFAULT_HOT_WINDOW_DAYS, cardActivityTimestamp, isHotCard, isHotJob, jobActivityTimestamp, type MaintenanceCardLane, type MaintenanceCardOrder } from "./core/maintenance/cadence.js";
import { findDistillationJob, readDistillationJobsSnapshot, distillationJobsSignature, mutateMaintenanceJob, mutateMaintenanceJobs, withDistillationJobsBatch, outsideDistillationJobsBatch, flushDistillationJobs } from "./distillation-jobs.js";
import { hasColdField } from "./cold-ledger.js";
import { skipDistillationControl } from "./distillation-control.js";
import { submitDistillationControl, type DistillationSubmitDeps } from "./distillation-submit.js";
import { distillationRevisionBody, validateDurableMemoryContent } from "./distillation-contract.js";
import { validateDistillationEvidenceChain } from "./distillation-evidence.js";
import { resolveToolScope } from "./context-router.js";
import { readMemoryControlData } from "./memory-control-plane.js";
import { buildProjectModel } from "./shell/archify/project-model.js";
import { parseArchitectureCognitiveMapCandidate, buildArchitectureCognitiveMap } from "./archify/architecture-cognitive-map.js";
import { architectureDocRefs } from "./archify/map-bootstrap.js";
import { timelineLinkDate } from "./archify/memory-visualization.js";
import type { ProjectArchitectureSource } from "./architecture-source.js";
import { normalizeClientProfile } from "./core/maintenance/profile.js";
import { planL2Chunks, L2_INSTRUCTIONS } from "./core/maintenance/chunk.js";
import { maintenanceBacklog } from "./core/maintenance/backlog.js";
import { cardEstTokens, estimateTokens } from "./core/maintenance/estimate.js";
import { structureFingerprint, chunkFingerprint, gapCheckFingerprint } from "./core/maintenance/structure-fingerprint.js";
import { maintenanceGenerators } from "./core/maintenance/registry.js";
import { currentTimelineBatchHash, TIMELINE_DIGEST_KEY } from "./core/maintenance/timeline-digest.js";
import { inlineDispatchBudget } from "./core/maintenance/dispatch.js";
import { decideOffer } from "./core/maintenance/offer-policy.js";
import { validateCardAnswer } from "./core/maintenance/validate.js";
import { completeBranchJobWithEvents } from "./branch-drafts.js";
import { mergeChunkEvents, normalizeL2EventKey, datedL2Headings } from "./core/maintenance/merge-l2.js";
import { QUALITY_INSTRUCTIONS, REVIEW_INSTRUCTIONS, qualitySchema } from "./core/maintenance/quality.js";
import { L2_CHUNK_ANSWER_SCHEMA } from "./core/maintenance/answers.js";

export interface MaintenanceDeps { stateRoot: string; readVisualization?: typeof readMemoryControlData; completeBranchJob?: typeof completeBranchJobWithEvents; runtime: DistillationSubmitDeps & { architecture: DistillationSubmitDeps["architecture"] & Pick<ProjectArchitectureSource, "listProjectArchitectureMarkdown" | "getProjectCodeCitations">; memoryClient: DistillationSubmitDeps["memoryClient"] & TurnSessionWriter } }
interface ClockInput { now?: number }
interface Actor { harness?: string; profile?: ClientProfile | unknown; client?: string }
type Log = (entry: MaintenanceLogEntry) => void;
const MERGE_HARNESS = "memhub-card-merge";
export const inlineTurnOwner = (eventId: string) => `memhub-in-turn:${eventId}`;
/** Stable key for the client that opened a turn: platform plus the User-Agent product token when known. */
export const maintenanceClientKey = (source?: { platform?: string; clientAgent?: string }) =>
  source?.platform ? source.platform + (source.clientAgent ? `:${source.clientAgent}` : "") : undefined;
/** Remote MCP/CLI turns get no pushed card unless the client declares it processes cards in an isolated subagent. */
export const remoteMaintenancePlatform = (platform?: string) => platform === "remote-mcp" || platform === "remote-cli";
export const cardDelegateOptIn = (profile: unknown) =>
  Boolean(profile && typeof profile === "object" && (profile as { execution?: unknown }).execution === "delegate");
/**
 * Breaker key for cards pushed by litsan_turn. Opted-in remote clients get their own key (opt-in plus the declared model),
 * so a client that never submits cannot ride on another client's accepts through a shared User-Agent.
 */
export const autoPushClientKey = (source: { platform?: string; clientAgent?: string } | undefined, profile: unknown) => {
  const base = maintenanceClientKey(source);
  if (!base || !remoteMaintenancePlatform(source?.platform)) return base;
  if (!cardDelegateOptIn(profile)) return undefined;
  const model = (profile as { model?: unknown }).model;
  return `${base}|delegate${typeof model === "string" && model.trim() ? `|${model.trim().toLowerCase().slice(0, 80)}` : ""}`;
};
const inlineLease = (lease: NonNullable<MaintenanceCard["lease"]>) => lease.owner.startsWith("memhub-in-turn:") || lease.inline_token_budget !== undefined;
/**
 * Clients that keep taking pushed in-turn cards but never submit one stop receiving pushed cards, except one probe per interval.
 * Only leases logged with this client key count, matched per (owner, card): an accept of a card the client claimed explicitly
 * with litsan_card next does not lift the breaker. Unsubmitted = those leases later expired or released.
 */
export function clientNoSubmit(logs: readonly MaintenanceLogEntry[], client: string | undefined, config: MaintenanceConfig, now: number) {
  if (!client) return { blocked: false, unsubmitted: 0, accepted: 0 };
  const since = new Date(now - config.client_no_submit_window_days * 86400000).toISOString();
  const recent = logs.filter(e => e.ts >= since);
  const pair = (e: MaintenanceLogEntry) => `${e.harness}\u0000${e.card_id}`;
  const pushed = new Set(recent.filter(e => e.outcome === "leased" && e.client === client && e.harness.startsWith("memhub-in-turn:")).map(pair));
  const accepted = recent.filter(e => e.outcome === "accepted" && pushed.has(pair(e))).length;
  const unsubmitted = recent.filter(e => (e.outcome === "expired" || e.outcome === "released") && pushed.has(pair(e))).length;
  return { blocked: accepted === 0 && unsubmitted >= config.client_no_submit_min_unsubmitted, unsubmitted, accepted };
}

const open = (c: MaintenanceCard) => c.status === "pending" || c.status === "leased";
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function entry(card: MaintenanceCard, now: number, outcome: MaintenanceLogEntry["outcome"], actor: Actor = {}, extra: Partial<MaintenanceLogEntry> = {}): MaintenanceLogEntry {
  const profile = normalizeClientProfile(actor.profile);
  return { ts: new Date(now).toISOString(), account: card.account_id, card_id: card.card_id, kind: card.kind, project: card.project_id,
    ...(card.parent_job_id ? { parent_job_id: card.parent_job_id } : {}), harness: actor.harness ?? "mcp-harness", model: profile.model,
    profile: profile.execution, via: profile.execution === "background" ? "worker" : "direct", outcome, est_tokens: card.est_tokens, answer_chars: 0, ...(actor.client ? { client: actor.client } : {}), ...extra };
}
function supersede(card: MaintenanceCard, now: number, log: Log, store: MaintenanceStore) {
  markMaintenanceDirty(store); card.status = "superseded"; card.updated_at = new Date(now).toISOString(); log(entry(card, now, "superseded"));
}
function makeCard(input: Pick<MaintenanceCard, "key" | "kind" | "account_id" | "project_id" | "fingerprint" | "instructions" | "input" | "allowed_refs" | "answer_schema"> & Partial<Pick<MaintenanceCard, "parent_job_id" | "chunk" | "branch_id">> & { requested?: boolean }, now: number): MaintenanceCard {
  const { requested, ...fields } = input;
  return { ...fields, ...(requested ? { requested_at: new Date(now).toISOString() } : {}), card_id: randomBytes(12).toString("hex"), est_tokens: cardEstTokens(input), status: "pending", attempts: 0, rejections: 0,
    created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString() };
}

const parentIds = (set: MaintenanceCardSet) => set.parent_job_ids ?? [set.parent_job_id];
function parentFingerprint(job: MaintenanceReadonly<DistillationJob>): string {
  const { split_card_set: _split, maintenance_split_locked: _locked, ...fields } = job;
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
function parentsMatch(set: MaintenanceCardSet, jobs: readonly MaintenanceReadonly<DistillationJob>[]): boolean {
  return parentIds(set).every(id => {
    const job = jobs.find(j => j.job_id === id);
    return job && job.split_card_set === set.set_id && (job.status === "pending" || job.status === "leased" && job.leased_by === MERGE_HARNESS) &&
      (!set.parent_fingerprints || set.parent_fingerprints[id] === parentFingerprint(job));
  });
}
async function abortSet(deps: MaintenanceDeps, store: MaintenanceStore, set: MaintenanceCardSet, now: number, log: Log, backgroundOnly = false) {
  markMaintenanceDirty(store); set.status = "aborted";
  for (const card of store.cards.filter(c => set.card_ids.includes(c.card_id))) if (card.status !== "superseded") supersede(card, now, log, store);
  const jobs = await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId);
  const ids = parentIds(set).filter(id => jobs.some(j => j.job_id === id));
  if (ids.length) await mutateMaintenanceJobs(deps.stateRoot, deps.runtime.accountId, ids, parents => {
    for (const parent of parents) if (parent.split_card_set === set.set_id) {
      delete parent.split_card_set; delete parent.maintenance_split_locked;
      if (backgroundOnly) parent.maintenance_background_only = true;
    }
  });
}
async function finishCoalesced(deps: MaintenanceDeps, store: MaintenanceStore, set: MaintenanceCardSet, now: number, log: Log): Promise<boolean> {
  const ids = parentIds(set).slice(1);
  if (!ids.length) return true;
  const done = await mutateMaintenanceJobs(deps.stateRoot, deps.runtime.accountId, ids, parents => {
    if (parents.some(j => !(j.status === "completed" && j.maintenance_coalesced_into === set.parent_job_id) &&
      (j.status !== "pending" || j.split_card_set !== set.set_id || set.parent_fingerprints?.[j.job_id] !== parentFingerprint(j)))) return false;
    for (const job of parents) {
      job.status = "completed"; job.result_kind = "noop"; job.maintenance_coalesced_into = set.parent_job_id;
      job.completed_at = new Date(now).toISOString(); job.updated_at = job.completed_at;
      delete job.split_card_set; delete job.maintenance_split_locked;
    }
    return true;
  });
  if (!done) await abortSet(deps, store, set, now, log);
  return done;
}

async function mergeSet(deps: MaintenanceDeps, store: MaintenanceStore, set: MaintenanceCardSet, now: number, log: Log, checkpoint: () => Promise<void>): Promise<string | undefined> {
  scheduleQuality(store, set, now);
  const cards = set.card_ids.map(id => store.cards.find(c => c.card_id === id));
  if (set.status !== "open" || set.quality_blocked || !cards.length || cards.some(c => c?.status !== "accepted")) return;
  try {
    let parent = await findDistillationJob(deps.stateRoot, deps.runtime.accountId, set.parent_job_id);
    if (!parent) throw new Error("merge parent unavailable");
    if (parent.status === "completed") {
      if (!await finishCoalesced(deps, store, set, now, log)) return "coalesced parent changed";
      markMaintenanceDirty(store);
      set.status = "merged"; set.merged_at = parent.completed_at ?? new Date(now).toISOString(); set.result_job_id = parent.job_id; return;
    }
    if (!parentsMatch(set, await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId))) {
      await abortSet(deps, store, set, now, log); return "merge parent changed";
    }
    const accepted = cards as MaintenanceCard[];
    if (accepted.some(c => c.fingerprint !== chunkFingerprint(parent!.evidence_hash, c.allowed_refs)) || parent.split_card_set !== set.set_id) throw new Error("merge evidence changed");

    const parentBranchId = parent.branch_id ?? set.branch_id;
    if (parentBranchId) {
      const sortedCards = [...accepted].sort((a, b) => (a.chunk?.index ?? 0) - (b.chunk?.index ?? 0));
      const branchEvents: L2ChunkEvent[] = sortedCards.flatMap(c => ((c.result as L2ChunkAnswer)?.events ?? []));
      const cardIds = sortedCards.map(c => c.card_id);
      parent = await mutateMaintenanceJob(deps.stateRoot, deps.runtime.accountId, parent.job_id, job => {
        if (job.split_card_set !== set.set_id || accepted.some(c => c.fingerprint !== chunkFingerprint(job.evidence_hash, c.allowed_refs))) throw new Error("merge fence changed");
        if (job.status === "completed") return structuredClone(job);
        if (job.status !== "pending" && job.leased_by !== MERGE_HARNESS) throw new Error("parent owned by another worker");
        job.status = "leased"; job.leased_by = MERGE_HARNESS; job.lease_token ??= randomUUID();
        job.leased_until = new Date(now + 900000).toISOString(); job.attempts = Math.max(1, job.attempts ?? 0);
        job.maintenance_cards ??= accepted.map(c => ({ card_id: c.card_id, evidence_refs: c.allowed_refs.slice() }));
        job.updated_at = new Date(now).toISOString();
        if (set.parent_fingerprints) set.parent_fingerprints[job.job_id] = parentFingerprint(job);
        markMaintenanceDirty(store);
        return structuredClone(job);
      });
      await checkpoint();
      if (parent.status !== "completed") {
        const completeBranch = deps.completeBranchJob ?? completeBranchJobWithEvents;
        await completeBranch({
          stateRoot: deps.stateRoot,
          accountId: deps.runtime.accountId,
          jobId: parent.job_id,
          leaseOwner: MERGE_HARNESS,
          leaseToken: parent.lease_token,
          projects: deps.runtime.projects,
          events: branchEvents,
          cardIds,
          now: new Date(now)
        });
      }
      set.status = "merged"; set.merged_at = new Date(now).toISOString(); set.result_job_id = parent.job_id;
      return;
    }

    const model = await buildProjectModel(deps.runtime, { stateRoot: deps.stateRoot, projectId: set.project_id, l2: [], todos: [] });
    const latest = [...model.revisions].sort((a, b) => cmp(a.committed_at, b.committed_at) || cmp(a.ref.split(":").at(-1)!, b.ref.split(":").at(-1)!)).at(-1);
    const jobs = await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId);
    const baseJob = latest ? jobs.find(j => `l2:${j.result_id}:${j.job_id}` === latest.ref) : undefined;
    const events = accepted.flatMap(c => (c.result as L2ChunkAnswer).events.map((event, eventIndex) => ({ chunkIndex: c.chunk!.index, eventIndex, event, cardId: c.card_id })));
    const content = parent.maintenance_merge_content ?? mergeChunkEvents({ baseContent: baseJob ? distillationRevisionBody(baseJob) : null,
      canonicalTitle: canonicalLayerTitle("l2", set.project_id), events }).content;
    parent = await mutateMaintenanceJobs(deps.stateRoot, deps.runtime.accountId, parentIds(set), parents => {
      if (!parentsMatch(set, parents)) throw new Error("merge fence changed");
      const job = parents[0]!;
      if (accepted.some(c => c.fingerprint !== chunkFingerprint(job.evidence_hash, c.allowed_refs))) throw new Error("merge evidence changed");
      if (job.status !== "pending" && job.leased_by !== MERGE_HARNESS) throw new Error("parent owned by another worker");
      job.evidence = [...new Map(parents.flatMap(j => j.evidence).map(item => [item.ref, item])).values()];
      job.evidence_refs = [...new Set(parents.flatMap(j => j.evidence_refs))];
      job.status = "leased"; job.leased_by = MERGE_HARNESS; job.lease_token ??= randomUUID();
      job.leased_until = new Date(now + 900000).toISOString(); job.attempts = Math.max(1, job.attempts ?? 0);
      job.maintenance_merge_content ??= content;
      job.maintenance_cards ??= accepted.map(c => ({ card_id: c.card_id, evidence_refs: c.allowed_refs.slice() }));
      job.updated_at = new Date(now).toISOString();
      if (set.parent_fingerprints) set.parent_fingerprints[job.job_id] = parentFingerprint(job);
      markMaintenanceDirty(store);
      return structuredClone(job);
    });
    // Persist every partial before crossing the external Core boundary.
    await checkpoint();
    if (parent.status !== "completed") {
      if (!events.length) await skipDistillationControl({ ...deps, jobId: parent.job_id, sourceHarness: MERGE_HARNESS, leaseToken: parent.lease_token });
      else await submitDistillationControl({ ...deps, sourceHarness: MERGE_HARNESS, leaseToken: parent.lease_token,
        args: { job_id: parent.job_id, kind: "l2", scope: "project", project: set.project_id, content,
          evidence_refs: [...new Set(accepted.flatMap(c => c.allowed_refs))], source_harness: MERGE_HARNESS,
          tags: ["maintenance-cards", `card-set:${set.set_id}`] }, resolveToolScope, validateDistillationEvidenceChain });
    }
    if (!await finishCoalesced(deps, store, set, now, log)) return "coalesced parent changed";
    markMaintenanceDirty(store);
    set.status = "merged"; set.merged_at = new Date(now).toISOString(); set.result_job_id = parent.job_id;
  } catch (error) {
    const current = await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId);
    if (set.status === "open" && current.find(j => j.job_id === set.parent_job_id)?.status !== "completed" && !parentsMatch(set, current))
      await abortSet(deps, store, set, now, log);
    const detail = error instanceof Error ? error.message : String(error);
    log(entry(cards[0]!, now, "merge_failed", { harness: MERGE_HARNESS, profile: { execution: "background" } }, { detail, est_tokens: 0 }));
    return detail;
  }
}

// Replacement cards retain immutable accepted candidates; only reviewed leaves enter the merge.
function scheduleQuality(store: MaintenanceStore, set: MaintenanceCardSet, now: number): void {
  if (set.status !== "open" || set.quality_blocked) return;
  for (const id of [...set.card_ids]) {
    const source = store.cards.find(c => c.card_id === id);
    if (!source || source.status !== "accepted" || source.quality_next_card_id) continue;
    const input = source.input as L2ChunkInput, answer = source.result as L2ChunkAnswer;
    if (!answer || !Array.isArray(answer.events)) {
      set.quality_blocked = "Accepted card is missing its saved candidate; original evidence retained for inspection.";
      markMaintenanceDirty(store); return;
    }
    const review = input.stage !== "review";
    const deferred = answer.facts?.filter(f => f.disposition === "deferred") ?? [];
    if (!review && !deferred.length) continue;
    if (!review && (input.continuation ?? 0) >= 3) {
      set.quality_blocked = "Fact overflow remains after 3 continuations; original evidence and candidates retained for review.";
      markMaintenanceDirty(store); return;
    }
    const nextInput: L2ChunkInput = { items: structuredClone(input.items), quality: "facts-v1", stage: review ? "review" : "extract",
      ...(input.context_items ? { context_items: structuredClone(input.context_items) } : {}),
      continuation: (input.continuation ?? 0) + (review ? 0 : 1),
      ...(review ? { candidate: structuredClone(answer), required_facts: input.required_facts, completed_facts: input.completed_facts } : {
        required_facts: structuredClone(deferred), completed_facts: [...input.completed_facts ?? [], ...answer.facts?.filter(f => f.disposition === "kept") ?? []] }) };
    const next = makeCard({ key: `${source.key}:${review ? "review" : "continue"}`, kind: "l2_chunk", account_id: source.account_id,
      project_id: source.project_id, branch_id: source.branch_id, parent_job_id: source.parent_job_id,
      chunk: { index: source.chunk!.index + (review ? 0 : 1), of: source.chunk!.of + (review ? 0 : 1) },
      fingerprint: source.fingerprint, allowed_refs: source.allowed_refs.slice(), input: nextInput,
      instructions: review ? REVIEW_INSTRUCTIONS : QUALITY_INSTRUCTIONS, answer_schema: qualitySchema(L2_CHUNK_ANSWER_SCHEMA) }, now);
    markMaintenanceDirty(store); source.quality_next_card_id = next.card_id;
    if (review) set.card_ids[set.card_ids.indexOf(id)] = next.card_id;
    else {
      for (const c of store.cards.filter(c => set.card_ids.includes(c.card_id))) {
        if (c.chunk!.index > source.chunk!.index) c.chunk!.index++;
        c.chunk!.of++;
      }
      set.card_ids.splice(set.card_ids.indexOf(id) + 1, 0, next.card_id);
    }
    store.cards.push(next);
    if (next.est_tokens > 8000) set.quality_blocked = "Quality follow-up exceeds 8000 input tokens; evidence retained, not silently merged.";
  }
}

function artifactSnapshot(store: MaintenanceStore, projectId: string) {
  const snapshot = new Map(Object.entries(store.artifacts ?? {}).flatMap(([key, value]) => {
    const [project, name] = JSON.parse(key) as [string, string];
    return project === projectId ? [[name, structuredClone(value)] as const] : [];
  }));
  return { get: (key: string): unknown => structuredClone(snapshot.get(key)) };
}

function replanUntouchedL2(store: MaintenanceStore, jobs: readonly MaintenanceReadonly<DistillationJob>[], projectId: string, branchId: string, budget: number, now: number, log: Log) {
  const ready = store.cards.some(c => c.kind === "l2_chunk" && c.project_id === projectId && (c.branch_id ?? "main") === branchId &&
    open(c) && (!c.lease || Date.parse(c.lease.until) <= now) && sequentialReady(store, c) && currentCardView(c).est_tokens <= budget);
  if (ready && budget < 5000) return;
  const generator = maintenanceGenerators.get("l2_chunk")!;
  for (const set of store.sets.filter(s => s.status === "open" && s.project_id === projectId && (s.branch_id ?? "main") === branchId)
    .sort((a, b) => cmp(a.created_at, b.created_at))) {
    const cards = set.card_ids.map(id => store.cards.find(c => c.card_id === id));
    if (!cards.length || cards.some(c => !c || c.kind !== "l2_chunk" || c.status !== "pending" || c.attempts || c.rejections || c.lease || c.result || c.requested_at)) continue;
    const existing = (cards as MaintenanceCard[]).sort((a, b) => (a.chunk?.index ?? -1) - (b.chunk?.index ?? -1));
    if (existing.some((c, i) => c.chunk?.index !== i || c.chunk.of !== existing.length) ||
      !(existing.some(c => currentCardView(c).est_tokens > budget) || budget >= 5000 && existing.length > 1) || !parentsMatch(set, jobs)) continue;
    const parents = parentIds(set).map(id => jobs.find(j => j.job_id === id));
    if (parents.some(j => !j || j.status !== "pending" || j.attempts || j.leased_by || j.leased_until)) continue;
    const evidence = [...new Map(parents.flatMap(j => j!.evidence).map(item => [item.ref, structuredClone(item)])).values()];
    if (!isDeepStrictEqual(existing.flatMap(c => (c.input as L2ChunkInput).items), evidence)) continue;
    const drafts = generator.ensure({ accountId: set.account_id, projectId, map: null,
      jobs: [{ ...parents[0]!, evidence }], events: [], artifacts: artifactSnapshot(store, projectId),
      l2ChunkBudget: Math.max(500, budget - 400) }, now);
    const replacements = drafts.map(draft => makeCard({ ...draft, instructions: generator.instructions, answer_schema: generator.answerSchema }, now));
    const splitting = existing.some(c => currentCardView(c).est_tokens > budget);
    if ((splitting ? replacements.length <= existing.length : replacements.length >= existing.length) || replacements.some(c => c.est_tokens > budget)) continue;
    for (const card of existing) supersede(card, now, log, store);
    set.card_ids = replacements.map(c => c.card_id);
    store.cards.push(...replacements);
    markMaintenanceDirty(store);
    return;
  }
}

async function ensureLocked(deps: MaintenanceDeps, store: MaintenanceStore, log: Log, checkpoint: () => Promise<void>, projectId: string | undefined, now: number, l2Only = false, l2ChunkBudget?: number, replanBranch?: string, hotOnlyCutoffMs?: number): Promise<void> {
  return withDistillationJobsBatch(deps.stateRoot, () => generateLocked(deps, store, log, checkpoint, projectId, now, l2Only, l2ChunkBudget, replanBranch, hotOnlyCutoffMs));
}
async function generateLocked(deps: MaintenanceDeps, store: MaintenanceStore, log: Log, checkpoint: () => Promise<void>, projectId: string | undefined, now: number, l2Only: boolean, l2ChunkBudget?: number, replanBranch?: string, hotOnlyCutoffMs?: number): Promise<void> {
  const accountId = deps.runtime.accountId;
  // Retire cards created by the reverted code-review experiment without deleting their history.
  for (const card of store.cards) if (String(card.kind) === "code_change_review" && open(card) && (!projectId || card.project_id === projectId))
    supersede(card, now, log, store);
  const initialOpen = new Set(store.sets.filter(s => s.status === "open").map(s => s.set_id));
  for (const set of store.sets.filter(s => s.status === "open" && (!projectId || s.project_id === projectId))) {
    scheduleQuality(store, set, now);
    if (set.card_ids.length && set.card_ids.every(id => store.cards.find(c => c.card_id === id)?.status === "accepted")) {
      await outsideDistillationJobsBatch(deps.stateRoot, () => mergeSet(deps, store, set, now, log, checkpoint));
    }
  }
  let jobs = await readDistillationJobsSnapshot(deps.stateRoot, accountId);
  for (const set of store.sets.filter(s => s.status === "open" && (!projectId || s.project_id === projectId))) {
    const parent = jobs.find(j => j.job_id === set.parent_job_id);
    if (!parentsMatch(set, jobs) || store.cards.some(c => set.card_ids.includes(c.card_id) && c.fingerprint !== chunkFingerprint(parent?.evidence_hash ?? "", c.allowed_refs)))
      await abortSet(deps, store, set, now, log);
  }
  // A crash between claiming the ledger and checkpointing a new set must not strand untouched parents.
  const orphanIds = jobs.filter(j => j.status === "pending" && !j.attempts && j.split_card_set &&
    (!projectId || j.project_id === projectId) && !store.sets.some(s => s.set_id === j.split_card_set && s.status === "open")).map(j => j.job_id);
  if (orphanIds.length) await mutateMaintenanceJobs(deps.stateRoot, accountId, orphanIds, parents => {
    for (const parent of parents) if (parent.status === "pending" && !parent.attempts && parent.split_card_set &&
      !store.sets.some(s => s.set_id === parent.split_card_set && s.status === "open")) { delete parent.split_card_set; delete parent.maintenance_split_locked; }
  });
  jobs = await readDistillationJobsSnapshot(deps.stateRoot, accountId);
  if (l2Only && projectId && l2ChunkBudget !== undefined && replanBranch !== undefined)
    replanUntouchedL2(store, jobs, projectId, replanBranch, l2ChunkBudget, now, log);
  // Leave room for prior events and recent timeline headings added during load.
  const chunkBudget = l2ChunkBudget === undefined ? undefined : Math.max(500, l2ChunkBudget - 400);
  const pending = jobs.filter(j => j.target === "l2" && j.project_id && (!projectId || j.project_id === projectId) &&
    (hotOnlyCutoffMs === undefined || jobActivityTimestamp(j) >= hotOnlyCutoffMs))
    .sort((a, b) => cmp(a.project_id!, b.project_id!) || cmp(a.created_at, b.created_at) || cmp(a.job_id, b.job_id));
  const abortedParents = new Set(store.sets.filter(s => initialOpen.has(s.set_id) && s.status === "aborted").flatMap(parentIds));
  const eligible = (job: MaintenanceReadonly<DistillationJob>) => job.status === "pending" && !job.attempts && !job.leased_by && !job.leased_until &&
    !abortedParents.has(job.job_id) && !job.split_card_set && !job.l2_restructure && !job.maintenance_background_only &&
    !store.sets.some(s => parentIds(s).includes(job.job_id) && s.status !== "aborted");
  for (let index = 0; index < pending.length; index++) {
    const job = pending[index]!;
    if (!eligible(job)) continue;
    const parents = [job];
    let evidence = structuredClone(job.evidence) as DistillationJob["evidence"];
    let plan = planL2Chunks(evidence, chunkBudget);
    if ("background_only" in plan) {
      await mutateMaintenanceJob(deps.stateRoot, accountId, job.job_id, j => { if (j.status === "pending" && !j.split_card_set) j.maintenance_background_only = true; }); continue;
    }
    // Only consecutive main jobs share a set. Branch drafts, restructures and appends are barriers.
    if (!job.branch_id && !job.l2_append) for (let next = index + 1; next < pending.length; next++) {
      const candidate = pending[next]!;
      if (!eligible(candidate) || candidate.l2_append || candidate.project_id !== job.project_id || candidate.branch_id !== job.branch_id) break;
      const union = [...new Map([...evidence, ...structuredClone(candidate.evidence) as DistillationJob["evidence"]].map(item => [item.ref, item])).values()];
      const combined = planL2Chunks(union, chunkBudget);
      if ("background_only" in combined || combined.chunks.length !== 1 || cardEstTokens({ kind: "l2_chunk", instructions: maintenanceGenerators.get("l2_chunk")!.instructions, input: { items: union } }) > (chunkBudget ?? 6000)) break;
      parents.push(candidate); evidence = union; plan = combined; index = next;
    }
    if (!plan.chunks.length) continue;
    const setId = randomUUID(), generator = maintenanceGenerators.get("l2_chunk")!;
    const cards = generator.ensure({ accountId, projectId: job.project_id!, map: null, jobs: [{ ...job, evidence }], events: [], artifacts: artifactSnapshot(store, job.project_id!), ...(chunkBudget === undefined ? {} : { l2ChunkBudget: chunkBudget }) }, now)
      .map(draft => makeCard({ ...draft, instructions: generator.instructions, answer_schema: generator.answerSchema }, now));
    const claimed = await mutateMaintenanceJobs(deps.stateRoot, accountId, parents.map(j => j.job_id), current => {
      if (current.some((j, i) => !eligible(j) || parentFingerprint(j) !== parentFingerprint(parents[i]!))) return false;
      for (const j of current) { j.split_card_set = setId; if (parents.length > 1) j.maintenance_split_locked = true; }
      return true;
    });
    if (!claimed) continue;
    markMaintenanceDirty(store); store.cards.push(...cards);
    store.sets.push({ set_id: setId, parent_job_id: job.job_id, ...(parents.length > 1 ? { parent_job_ids: parents.map(j => j.job_id) } : {}),
      parent_fingerprints: Object.fromEntries(parents.map(j => [j.job_id, parentFingerprint(j)])), account_id: accountId, project_id: job.project_id!,
      ...(job.branch_id ? { branch_id: job.branch_id } : {}), card_ids: cards.map(c => c.card_id), status: "open", created_at: new Date(now).toISOString() });
  }
  jobs = await readDistillationJobsSnapshot(deps.stateRoot, accountId);
  // Claims must be durable before the cards checkpoint and its ledger signature.
  await flushDistillationJobs(deps.stateRoot);
  if (l2Only) return;
  const jobsSignature = await distillationJobsSignature(deps.stateRoot);
  const projects = await deps.runtime.projects.list(accountId);
  for (const project of projects.filter(p => !projectId || p.projectId === projectId)) {
    const current = await deps.runtime.architecture.inspectProjectCognitiveMap({ accountId, projectId: project.projectId });
    const fp = structureFingerprint(current.map);
    const artifacts = artifactSnapshot(store, project.projectId);
    for (const card of store.cards.filter(c => c.project_id === project.projectId && c.kind !== "l2_chunk" && c.kind !== "timeline_digest" && open(c))) {
      const fence = cardFence(card, current.map, fp, artifacts);
      if (card.fingerprint !== fence) supersede(card, now, log, store);
    }
    const storageIds = new Set(await deps.runtime.projects.storageIds(accountId, project.projectId));
    // Digest every completed L2 revision ref: filter by project first and check cold metadata lazily.
    const revisionRefs = jobs.filter(j => j.status === "completed" && j.target === "l2" && j.result_kind === "l2" &&
      j.project_id && storageIds.has(j.project_id) && j.result_id && hasColdField(j as never, "result_content"))
      .map(j => `l2:${j.result_id}:${j.job_id}`).sort();
    const headRef = revisionRefs.length ? createHash("sha256").update(revisionRefs.join("\n")).digest("hex") : null;
    const marker = store.generation[generationKey(project.projectId)];
    // Registering a new generator kind (e.g. after a deploy) must rerun generation once.
    const generators = [...maintenanceGenerators.keys()].sort().join(",");
    if (store.generation_jobs?.[generationKey(project.projectId)] !== jobsSignature) {
      markMaintenanceDirty(store); (store.generation_jobs ??= {})[generationKey(project.projectId)] = jobsSignature;
    }
    if (marker?.structure_fp === fp && marker.l2_head_ref === headRef && marker.generators === generators) {
      continue;
    }
    // Reuse the Control Plane's complete model assembly and canonical Core-head selection.
    const visual = await (deps.readVisualization ?? readMemoryControlData)({ ...deps, projects, projectId: project.projectId, kind: "visualization", includeTimelineBranches: false }) as MemoryVisualizationPayload;
    for (const card of store.cards.filter(c => c.project_id === project.projectId && c.kind === "timeline_digest" && open(c)))
      if (card.fingerprint !== currentTimelineBatchHash(card, visual.state.events, artifacts.get(TIMELINE_DIGEST_KEY))) supersede(card, now, log, store);
    const model = await buildProjectModel(deps.runtime, { stateRoot: deps.stateRoot, projectId: project.projectId, l2: [], todos: project.todos ?? [] });
    const architectureSources = current.map && [...maintenanceGenerators.values()].some(g => g.needs?.includes("architectureSources"))
      ? architectureDocRefs(project.projectId, await deps.runtime.architecture.listProjectArchitectureMarkdown({ accountId, projectId: project.projectId })).sources
      : undefined;
    const events = visual.state.events.map(event => ({ ...event, link_date: timelineLinkDate(event) }));
    const codeEvidence = current.map ? await deps.runtime.architecture.getProjectCodeCitations?.({ accountId, projectId: project.projectId,
      refs: current.map.source_evidence_refs }) ?? [] : [];
    for (const generator of maintenanceGenerators.values()) {
      if (generator.kind === "l2_chunk") continue;
      let count = store.cards.filter(c => c.project_id === project.projectId && c.kind === generator.kind && open(c)).length;
      for (const draft of generator.ensure({ accountId, projectId: project.projectId, model, map: current.map, jobs: jobs.filter(j => j.project_id && storageIds.has(j.project_id)), events, gaps: visual.quality.gaps, artifacts, ...(generator.needs?.includes("architectureSources") ? { architectureSources, codeEvidence } : {}) }, now)) {
        if ((generator.kind === "arch_link" && count >= 20) || (generator.kind === "gap_check" && count >= 10)) break;
        if (store.cards.some(c => c.key === draft.key)) continue;
        const card = makeCard({ ...draft, instructions: generator.instructions, answer_schema: generator.answerSchema }, now);
        // The fingerprint may have suffixes (review round/flag); match the target before it.
        const prior = store.cards.filter(c => c.status === "superseded" && c.kind === card.kind &&
          c.project_id === card.project_id && c.branch_id === card.branch_id && logicalTarget(c) === logicalTarget(card) && c.requested_at)
          .map(c => c.requested_at!).sort()[0];
        if (prior && (!card.requested_at || prior < card.requested_at)) card.requested_at = prior;
        if (card.est_tokens <= 8000) { store.cards.push(card); count++; }
      }
    }
    markMaintenanceDirty(store);
    store.generation[generationKey(project.projectId)] = { structure_fp: fp, l2_head_ref: headRef, generators, at: new Date(now).toISOString() };
  }
}
function logicalTarget(card: MaintenanceCard): string {
  const fingerprint = card.key.lastIndexOf(`:${card.fingerprint}`);
  if (fingerprint >= 0) return card.key.slice(0, fingerprint);
  // Reviews use a separate hash before their round/flag suffix.
  const match = /:[a-f0-9]{32,64}(?=(?::r[12](?::f.*)?)?$)/.exec(card.key);
  return match ? card.key.slice(0, match.index) : card.key;
}
export async function markRequested(input: MaintenanceDeps & ClockInput & { projectId: string; kinds: MaintenanceCardKind[] }): Promise<number> {
  const now = input.now ?? Date.now();
  return withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, async (store, log, checkpoint) => {
    await ensureLocked(input, store, log, checkpoint, input.projectId, now);
    let count = 0;
    for (const card of store.cards) if (card.project_id === input.projectId && input.kinds.includes(card.kind) && open(card) && !card.requested_at) {
      markMaintenanceDirty(store); card.requested_at = new Date(now).toISOString(); card.updated_at = card.requested_at; count++;
    }
    return count;
  });
}
/** Informational metadata only: never generate, offer or lease a card. */
export async function maintenanceWaiting(input: { stateRoot: string; runtime: { accountId: string }; projectId?: string | null }) {
  if (!input.projectId) return;
  try {
    if ((await getMaintenanceConfig(input.stateRoot)).conversation_maintenance === "off") return;
    const store = await readMaintenanceStore(input.stateRoot, input.runtime.accountId);
    const requested = store.cards.filter(c => c.project_id === input.projectId && open(c) && c.requested_at).length;
    if (!requested) return;
    const result = { project: input.projectId, requested,
      note: `${requested} maintenance task(s) you requested are waiting; an agent with LITSAN can pick them up after answering (litsan_card action=next).` };
    if (Buffer.byteLength(JSON.stringify(result)) <= 240) return result;
  } catch (error) {
    console.error("[litsan] maintenance waiting:", error instanceof Error ? error.message : String(error));
  }
}
export async function ensureCards(input: MaintenanceDeps & ClockInput & { projectId?: string }) {
  const now = input.now ?? Date.now();
  await withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, (store, log, checkpoint) => ensureLocked(input, store, log, checkpoint, input.projectId, now));
}
async function summary(deps: { stateRoot: string; runtime: { accountId: string } }, store: MaintenanceStore, projectId: string | undefined, now: number, detailed = false, hotWindowDaysInput?: number) {
  const hotWindowDays = hotWindowDaysInput ?? DEFAULT_HOT_WINDOW_DAYS;
  const scopedCards = store.cards.filter(c => !projectId || c.project_id === projectId);
  const sets = store.sets.filter(s => !projectId || s.project_id === projectId);
  const jobs = (await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId)).filter(j => !projectId || j.project_id === projectId);
  const allLogs = (await readMaintenanceLog(deps.stateRoot, deps.runtime.accountId)).filter(e => !projectId || e.project === projectId);
  const backlog = maintenanceBacklog(scopedCards, sets, jobs, allLogs, now);
  const opportunities = detailed ? (await readMaintenanceOfferState(deps.stateRoot, deps.runtime.accountId, now)).opportunities ?? [] : [];
  const cards = backlog.active_cards;
  const day = new Date(now).toISOString().slice(0, 10);
  const logs = allLogs.filter(e => e.ts.startsWith(day));
  const kinds = Object.fromEntries((["l2_chunk", "arch_link", "gap_check", "arch_review", "timeline_digest"] as const).map(kind => [kind, {
    pending: cards.filter(c => c.kind === kind && (resolveEffectiveStatus(c.status, c.lease?.until, now) === "pending")).length,
    ...(cards.some(c => c.kind === kind && c.status === "pending" && c.inline_retry_after && Date.parse(c.inline_retry_after) > now)
      ? { inline_deferred: cards.filter(c => c.kind === kind && c.status === "pending" && c.inline_retry_after && Date.parse(c.inline_retry_after) > now).length } : {}),
    requested_pending: cards.filter(c => c.kind === kind && open(c) && c.requested_at).length,
    leased: cards.filter(c => c.kind === kind && resolveEffectiveStatus(c.status, c.lease?.until, now) === "leased").length,
    accepted_today: logs.filter(e => e.kind === kind && e.outcome === "accepted").length,
    rejected_today: logs.filter(e => e.kind === kind && e.outcome === "rejected").length
  }]));
  const pending = cards.filter(c => resolveEffectiveStatus(c.status, c.lease?.until, now) === "pending");
  const leased = cards.filter(c => resolveEffectiveStatus(c.status, c.lease?.until, now) === "leased");
  const hotPending = pending.filter(c => isHotCard(c, now, hotWindowDays, sets));
  const debtPending = pending.filter(c => !isHotCard(c, now, hotWindowDays, sets));
  const hotLeased = leased.filter(c => isHotCard(c, now, hotWindowDays, sets));
  const debtLeased = leased.filter(c => !isHotCard(c, now, hotWindowDays, sets));
  const representedParents = new Set(sets.filter(s => s.status === "open").flatMap(parentIds));
  const unmaterializedL2 = jobs.filter(j => j.target === "l2" && ["pending", "leased"].includes(j.status) && !representedParents.has(j.job_id));
  const hotUnmaterialized = unmaterializedL2.filter(j => isHotJob(j, now, hotWindowDays));
  const debtUnmaterialized = unmaterializedL2.filter(j => !isHotJob(j, now, hotWindowDays));
  const branchSetsOpen = sets.filter(s => s.status === "open" && Boolean(s.branch_id)).length;
  return { account_id: deps.runtime.accountId, project_id: projectId ?? null, kinds,
    lanes: {
      hot_window_days: hotWindowDays,
      hot: {
        pending: hotPending.length,
        l2_chunk_pending: hotPending.filter(c => c.kind === "l2_chunk").length,
        leased: hotLeased.length,
        unmaterialized_l2_jobs: hotUnmaterialized.length
      },
      debt: {
        pending: debtPending.length,
        l2_chunk_pending: debtPending.filter(c => c.kind === "l2_chunk").length,
        arch_pending: debtPending.filter(c => c.kind === "arch_review" || c.kind === "arch_link" || c.kind === "gap_check").length,
        leased: debtLeased.length,
        unmaterialized_l2_jobs: debtUnmaterialized.length
      }
    },
    ...(detailed ? { l2_backlog: backlog.summary,
    conversation_cadence: cadenceSummary(opportunities.filter(o => !projectId || o.project === projectId), jobs, allLogs, now) } : {}), oldest_pending_age_h: pending.length ? Math.round(Math.max(0, now - Math.min(...pending.map(c => Date.parse(c.created_at)))) / 36000) / 100 : 0,
    split_jobs: { open: sets.filter(s => s.status === "open" && parentIds(s).every(id => jobs.some(j => j.job_id === id && ["pending", "leased"].includes(j.status)))).length, merged_today: sets.filter(s => s.status === "merged" && s.merged_at?.startsWith(day)).length, aborted: sets.filter(s => s.status === "aborted").length },
    ...(branchSetsOpen > 0 ? { branch_sets_open: branchSetsOpen } : {}),
    background_only_jobs: jobs.filter(j => j.status === "pending" && j.maintenance_background_only && (!projectId || j.project_id === projectId)).length,
    est_tokens_today: logs.filter(e => e.outcome === "accepted").reduce((sum, e) => sum + e.est_tokens, 0) };
}
export function queueStatus(input: { stateRoot: string; runtime: { accountId: string }; now?: number; projectId?: string; detailed?: boolean; dry: true; hotWindowDays?: number }): ReturnType<typeof summary>;
export function queueStatus(input: MaintenanceDeps & ClockInput & { projectId?: string; detailed?: boolean; dry?: boolean; hotWindowDays?: number }): ReturnType<typeof summary>;
export async function queueStatus(input: { stateRoot: string; runtime: { accountId: string }; now?: number; projectId?: string; detailed?: boolean; dry?: boolean; hotWindowDays?: number }) {
  const now = input.now ?? Date.now();
  if (!input.dry) await ensureCards({ ...input, now } as MaintenanceDeps & ClockInput);
  return summary(input, await readMaintenanceStore(input.stateRoot, input.runtime.accountId), input.projectId, now, input.detailed, input.hotWindowDays);
}
function sequentialReady(store: MaintenanceStore, card: MaintenanceCard): boolean {
  if (card.kind !== "l2_chunk") return true;
  const set = store.sets.find(s => s.status === "open" && s.card_ids.includes(card.card_id));
  return Boolean(set && !set.quality_blocked && (!card.chunk?.index || store.cards.some(c => set.card_ids.includes(c.card_id) && c.chunk?.index === card.chunk!.index - 1 && c.status === "accepted")));
}
function priorEvents(store: MaintenanceStore, card: MaintenanceCard): NonNullable<L2ChunkInput["prior_events"]> {
  const set = store.sets.find(s => s.card_ids.includes(card.card_id));
  return store.cards.filter(c => set?.card_ids.includes(c.card_id) && c.status === "accepted" && (c.chunk?.index ?? 0) < (card.chunk?.index ?? 0))
    .sort((a, b) => a.chunk!.index - b.chunk!.index)
    .flatMap(c => ((c.result as L2ChunkAnswer)?.events ?? []).map(event => ({ key: normalizeL2EventKey(event.date + " " + event.title_en), date: event.date, title_en: event.title_en })));
}
export const SELF_SUMMARY_HINT_LABEL = "Draft hints only: short self-reports the recording model wrote about its own turn (agent_inferred). " +
  "Not evidence: never quote, cite or copy them; every claim must come from items.";
/** Turn self-summaries stored on L1 provenance, shown to l2_chunk cards as labelled hints, never as evidence. */
async function selfSummaryHints(deps: MaintenanceDeps, input: L2ChunkInput): Promise<L2ChunkInput["self_summary_hints"]> {
  const hints: { ref: string; text: string }[] = [];
  for (const item of input.items) {
    if (!item.ref.startsWith("l1:")) continue;
    const event = (await listCaptureEvents(deps.stateRoot, deps.runtime.accountId, { eventId: item.ref.slice(3), limit: 1 }).catch(() => []))[0];
    const summary = event?.provenance?.turn_summary as { text?: unknown } | undefined;
    if (summary && typeof summary.text === "string" && summary.text.trim()) hints.push({ ref: item.ref, text: summary.text.trim() });
  }
  return hints.length ? { label: SELF_SUMMARY_HINT_LABEL, hints } : undefined;
}
async function leaseInput(deps: MaintenanceDeps, store: MaintenanceStore, card: MaintenanceCard): Promise<MaintenanceCard["input"]> {
  if (card.kind !== "l2_chunk") return card.input;
  const { self_summary_hints: _stale, ...stored } = card.input as L2ChunkInput;
  const hints = await selfSummaryHints(deps, stored);
  const withHints = (value: L2ChunkInput): L2ChunkInput => hints ? { ...value, self_summary_hints: structuredClone(hints) } : value;
  const fits = (value: L2ChunkInput) => card.lease?.inline_token_budget === undefined || cardEstTokens({ ...card, input: value }) <= card.lease.inline_token_budget;
  if (stored.stage === "review") return hints && fits(withHints(stored)) ? withHints(stored) : stored;
  const model = await buildProjectModel(deps.runtime, { stateRoot: deps.stateRoot, projectId: card.project_id, l2: [], todos: [] });
  const latest = [...model.revisions].sort((a, b) => cmp(a.committed_at, b.committed_at) || cmp(a.ref.split(":").at(-1)!, b.ref.split(":").at(-1)!)).at(-1);
  let result: L2ChunkInput = withHints({ ...stored, prior_events: priorEvents(store, card), base_recent: datedL2Headings(latest?.content ?? "").slice(-5) });
  const cap = card.lease?.inline_token_budget;
  // Hints may shrink or go; source evidence must never be truncated to fit a lease.
  if (cap !== undefined) {
    if (result.self_summary_hints && !fits(result)) { const { self_summary_hints: _drop, ...rest } = result; result = rest; }
    while (result.base_recent?.length && cardEstTokens({ ...card, input: result }) > cap) result.base_recent.shift();
    while (result.prior_events?.length && cardEstTokens({ ...card, input: result }) > cap) result.prior_events.shift();
  }
  return result;
}
function inlineEligible(card: MaintenanceCard): boolean {
  return card.kind === "l2_chunk" || card.kind === "timeline_digest" || card.kind === "arch_review" && (card.input as { review_round?: number }).review_round === 1;
}
function deferSkippedInline(card: MaintenanceCard, now: number): void {
  card.inline_skips = Math.min((card.inline_skips ?? 0) + 1, 8);
  card.inline_retry_after = new Date(now + Math.min(6 * 3600000, 300000 * 2 ** (card.inline_skips - 1))).toISOString();
}
/** A held lease re-requested by the same turn: identifiers only; the input was already delivered (inline_load reloads it). */
function compactLease(card: MaintenanceCard) {
  return { card_id: card.card_id, kind: card.kind, project_id: card.project_id, est_tokens: card.est_tokens, fingerprint: card.fingerprint,
    lease_token: card.lease!.token, lease_until: card.lease!.until, resumed: true, input_omitted: true,
    note: "Same card as already sent in this turn; submit it, or call inline_load with card_id, lease_token and inline_turn_event to fetch the input again." };
}
export async function claimInlineMaintenance(input: MaintenanceDeps & ClockInput & {
  projectId: string; eventId: string; branchId: string; profile?: unknown;
  allowVisible?: boolean; resumeOnly?: boolean; hydrate?: boolean;
  /** autoPushClientKey(...) for cards pushed by litsan_turn or a submit continuation; enables the never-submits breaker. Explicit claims omit it. */
  client?: string;
  /** Explicit litsan_card next: a lease whose input this turn already received comes back as a compact pointer (reload with inline_load). */
  compactResume?: boolean;
  /** Explicit batch claim (1-5): returns cards[] within the turn's card and token allowance. */
  count?: number;
}) {
  const now = input.now ?? Date.now(), config = await getMaintenanceConfig(input.stateRoot), owner = inlineTurnOwner(input.eventId);
  const requestedDrain = input.count !== undefined;
  return withMaintenanceOfferState(input.stateRoot, input.runtime.accountId, now, async state => {
    const store = await readMaintenanceStore(input.stateRoot, input.runtime.accountId);
    const held = store.cards.find(c => c.project_id === input.projectId && (c.branch_id ?? 'main') === input.branchId &&
      c.status === 'leased' && c.lease?.owner === owner && Date.parse(c.lease.until) > now);
    const allLogs = await readMaintenanceLog(input.stateRoot, input.runtime.accountId);
    const logs = allLogs.filter(e => e.harness === owner).sort((a, b) => a.ts.localeCompare(b.ts));
    const leases = logs.filter(e => e.outcome === 'leased');
    const tokens = (cardId: string, fallback: number) => Math.max(fallback, ...logs.filter(e => e.card_id === cardId && e.outcome === 'loaded').map(e => e.est_tokens));
    const usedTokens = leases.filter(e => e.card_id !== held?.card_id).reduce((sum, e) => sum + tokens(e.card_id, e.est_tokens), 0);
    const jobs = await readDistillationJobsSnapshot(input.stateRoot, input.runtime.accountId);
    const scopedJobs = jobs.filter(j => j.project_id === input.projectId && (j.branch_id ?? 'main') === input.branchId);
    const opportunities = state.opportunities ??= [];
    const opportunity = opportunities.find(o => o.event_id === input.eventId && o.project === input.projectId && o.branch_id === input.branchId);
    const previous = opportunities.filter(o => o.project === input.projectId && o.branch_id === input.branchId && o.event_id !== input.eventId &&
      (!opportunity || o.started_at < opportunity.started_at)).sort((a,b) => b.started_at.localeCompare(a.started_at))[0];
    const sourceSince = opportunity?.source_window_since ?? previous?.started_at ?? new Date(now - 86400000).toISOString();
    const demand = sourceDemand(scopedJobs, Date.parse(sourceSince));
    const event = (await listCaptureEvents(input.stateRoot, input.runtime.accountId, { eventId: input.eventId, limit: 1 }))[0];
    const currentTokens = event && !scopedJobs.some(j => j.evidence_refs.includes('l1:' + input.eventId))
      ? estimateTokens([event.user_text, event.assistant_text, event.tool_summary, event.reasoning_summary].filter(Boolean).join('\n')) : 0;
    const incomingTokens = demand.incoming_source_tokens + currentTokens;
    const proposed = cadenceAllowance(incomingTokens, demand.pending_source_tokens + currentTokens,
      scopedJobs.filter(j => j.target === 'l2' && ['pending','leased'].includes(j.status)).length);
    // A growing capture may expand its allowance; review/queue changes cannot shrink or reset it.
    const allowance = opportunity ? { limit: Math.max(opportunity.allowance.limit, proposed.limit),
      totalTokens: Math.max(opportunity.allowance.totalTokens, proposed.totalTokens), timeMs: Math.max(opportunity.allowance.timeMs, proposed.timeMs) } : proposed;
    const backlog = maintenanceBacklog(store.cards.filter(c => c.project_id === input.projectId && (c.branch_id ?? 'main') === input.branchId),
      store.sets, jobs.filter(j => j.project_id === input.projectId && (j.branch_id ?? 'main') === input.branchId), [], now).summary;
    const profile = input.profile && typeof input.profile === "object" ? input.profile as ClientProfile : undefined;
    const reviewWaiting = store.cards.some(c => c.project_id === input.projectId && (c.branch_id ?? "main") === input.branchId &&
      c.kind === "l2_chunk" && (c.input as L2ChunkInput).stage === "review" && open(c) && sequentialReady(store, c) && (!c.lease || c.lease.owner === owner || Date.parse(c.lease.until) <= now));
    // Review carries the source and candidate; explicit client bounds still win.
    const dispatchProfile = reviewWaiting && profile?.max_card_tokens === undefined ? { ...profile, max_card_tokens: 8000 } : input.profile;
    const decision = inlineDispatchBudget({ profile: dispatchProfile, pending: backlog.pending_cards, oldestHours: backlog.oldest_pending_age_h,
      allowance,
      // A drain the owner asked for (batch next / batch-submit continuation) is not limited by the daily automatic-card caps.
      usedCards: leases.length - (held ? 1 : 0), usedTokens,
      dailyCardsLeft: requestedDrain ? Number.MAX_SAFE_INTEGER : config.daily_card_cap - state.cards_offered + (held ? 1 : 0),
      dailyTokensLeft: requestedDrain ? Number.MAX_SAFE_INTEGER : config.daily_est_token_cap - state.est_tokens_offered + (held ? tokens(held.card_id, held.est_tokens) : 0),
      // Opening the user's task is not model processing time; start when evidence is actually loaded.
      elapsedMs: logs.some(e => e.outcome === 'loaded') ? now - Date.parse(logs.find(e => e.outcome === 'loaded')!.ts) : 0,
      stopped: logs.some((e, index) => e.outcome === 'released' || ['rejected', 'expired'].includes(e.outcome) &&
        !logs.slice(index + 1).some(later => later.card_id === e.card_id && later.outcome === 'accepted')) });
    const record = (reason: string, issued = leases.length, spent = usedTokens + (held ? tokens(held.card_id, held.est_tokens) : 0)) => {
      const dispatch = { at: new Date(now).toISOString(), project: input.projectId,
        limit: reason === 'no_card' ? 0 : decision.limit, issued, total_token_budget: decision.totalTokens, used_tokens: spent, backlog: backlog.pending_cards, reason };
      state.last_dispatches = [dispatch, ...(state.last_dispatches ?? []).filter(d => d.project !== input.projectId)].slice(0, 50);
      const observed = { ...dispatch, event_id: input.eventId, branch_id: input.branchId, started_at: opportunity?.started_at ?? dispatch.at, source_window_since: sourceSince,
        incoming_source_tokens: incomingTokens, pending_source_tokens: demand.pending_source_tokens,
        pending_sources: demand.pending_sources, parent_jobs: backlog.parent_jobs, allowance };
      state.opportunities = [...opportunities.filter(o => o.event_id !== input.eventId || o.project !== input.projectId || o.branch_id !== input.branchId), observed]
        .filter(o => Date.parse(o.at) >= now - 30 * 86400000).slice(-500);
      return dispatch;
    };
    const disabled = config.conversation_maintenance === 'off' || config.conversation_maintenance === 'visible' && !input.allowVisible;
    // Only gate a fresh turn: a lease this turn already holds, or a continuation after a submit, is never cut off.
    const breaker = !held && leases.length === 0 && input.client ? clientNoSubmit(allLogs, input.client, config, now) : undefined;
    const lastProbe = input.client ? state.client_probes?.[input.client] : undefined;
    const probe = Boolean(breaker?.blocked) && !(lastProbe && now - Date.parse(lastProbe) < config.client_probe_interval_h * 3600000);
    const reason = disabled ? 'setting_off' : config.opted_out_projects.includes(input.projectId) ? 'opted_out' :
      breaker?.blocked && !probe && decision.reason === 'ready' ? 'client_no_submit' : decision.reason;
    if (reason !== 'ready') {
      if (held && ['time_budget', 'setting_off', 'opted_out', 'token_budget', 'daily_cap', 'turn_cap', 'backoff'].includes(reason))
        await releaseCard({ ...input, harness: owner, cardId: held.card_id, leaseToken: held.lease!.token });
      return { ok: true, card: null, dispatch: record(reason) };
    }
    const delivered = (cardId: string) => logs.some(e => e.card_id === cardId && e.outcome === 'loaded');
    if (input.count !== undefined) {
      const count = Math.max(1, Math.min(5, Math.trunc(input.count)));
      const heldCards = store.cards.filter(c => c.project_id === input.projectId && (c.branch_id ?? 'main') === input.branchId &&
        c.status === 'leased' && c.lease?.owner === owner && Date.parse(c.lease.until) > now);
      // Re-asking while leases are held is idempotent: the same cards come back, compact once their input was delivered.
      if (heldCards.length) {
        const cards = [];
        for (const held of heldCards) {
          if (delivered(held.card_id)) { cards.push(compactLease(held)); continue; }
          const loaded = await loadInlineCard({ ...input, inlineTurnId: input.eventId, inlineBranchId: input.branchId, cardId: held.card_id, leaseToken: held.lease!.token });
          cards.push(loaded.ok && loaded.card ? { ...loaded.card, resumed: true } : compactLease(held));
        }
        return { ok: true, cards, dispatch: record('resumed') };
      }
      const cards: Record<string, unknown>[] = [];
      let spent = usedTokens, issued = leases.length;
      for (let i = 0; i < count; i++) {
        const tokensLeft = decision.totalTokens - spent, cardsLeft = decision.limit - issued;
        // Per-turn card and token limits still apply; the daily automatic caps do not (drains are counted separately below).
        if (cardsLeft <= 0 || tokensLeft < 500) break;
        const picked = await nextCard({ ...input, harness: owner, profile: { execution: 'inline' }, kinds: ['l2_chunk', 'timeline_digest', 'arch_review'],
          leaseSeconds: 900, inlineL2MaxTokens: Math.min(decision.maxCardTokens, tokensLeft), inlineBranchId: input.branchId,
          inlineIgnoreBackoff: issued === 0, inlineFallbackMaxSkips: config.inline_fallback_max_skips, noResume: true, requestedDrain: true });
        if (!picked.card) break;
        const loaded = await loadInlineCard({ ...input, inlineTurnId: input.eventId, inlineBranchId: input.branchId,
          cardId: picked.card.card_id, leaseToken: picked.card.lease_token }).catch(() => ({ ok: false as const, code: "load_failed", card: undefined }));
        const tokens = loaded.card?.est_tokens ?? picked.card.est_tokens;
        if (!loaded.ok || !loaded.card || tokens > tokensLeft) {
          await releaseCard({ ...input, harness: owner, cardId: picked.card.card_id, leaseToken: picked.card.lease_token });
          break;
        }
        state.requested_cards = (state.requested_cards ?? 0) + 1; state.requested_est_tokens = (state.requested_est_tokens ?? 0) + tokens;
        spent += tokens; issued++;
        cards.push(loaded.card);
      }
      return { ok: true, cards, dispatch: record(cards.length ? 'issued' : backlog.pending_cards || backlog.unmaterialized_jobs ? 'no_eligible_card' : 'no_card', issued, spent) };
    }
    if (input.compactResume && held && delivered(held.card_id)) return { ok: true, card: compactLease(held), dispatch: record('resumed') };
    const selected = await nextCard({ ...input, harness: owner, profile: { execution: 'inline' },
      kinds: ['l2_chunk', 'timeline_digest', 'arch_review'], leaseSeconds: 900, inlineL2MaxTokens: decision.maxCardTokens,
      inlineBranchId: input.branchId, resumeInlineOnly: input.resumeOnly, inlineIgnoreBackoff: leases.length === 0,
      inlineFallbackMaxSkips: config.inline_fallback_max_skips, client: input.client });
    if (probe && selected.card && !selected.resumed) state.client_probes = Object.fromEntries([...Object.entries(state.client_probes ?? {}).filter(([key]) => key !== input.client), [input.client!, new Date(now).toISOString()]].slice(-50));
    if (!selected.card) {
      if (held && input.hydrate) await releaseCard({ ...input, harness: owner, cardId: held.card_id, leaseToken: held.lease!.token });
      return { ok: true, card: null, dispatch: record(held ? 'token_budget' : backlog.pending_cards || backlog.unmaterialized_jobs ? 'no_eligible_card' : 'no_card') };
    }
    // Open keeps its pointer contract; lazy claims and automatic continuation validate the complete input.
    if (!input.hydrate) {
      if (!selected.resumed) { state.cards_offered++; state.est_tokens_offered += selected.card.est_tokens; }
      return { ok: true, card: selected.card, dispatch: record(selected.resumed ? 'resumed' : 'issued',
        leases.length + (selected.resumed ? 0 : 1), usedTokens + selected.card.est_tokens) };
    }
    // Hydrate before accounting so contextual headings also consume the hard token allowance.
    const loaded = await loadInlineCard({ ...input, inlineTurnId: input.eventId, inlineBranchId: input.branchId,
      cardId: selected.card.card_id, leaseToken: selected.card.lease_token }).catch(error => {
        console.error("[litsan] automatic card load:", error);
        return { ok: false, code: "load_failed", card: undefined };
      });
    if (!selected.resumed) {
      state.cards_offered++;
      state.est_tokens_offered += loaded.card?.est_tokens ?? selected.card.est_tokens;
    }
    if (!loaded.ok || !loaded.card) {
      await releaseCard({ ...input, harness: owner, cardId: selected.card.card_id, leaseToken: selected.card.lease_token });
      return { ok: false, card: null, code: loaded.code, dispatch: record('backoff', leases.length + (selected.resumed ? 0 : 1)) };
    }
    const dispatch = record(selected.resumed ? 'resumed' : 'issued', leases.length + (selected.resumed ? 0 : 1), usedTokens + loaded.card.est_tokens);
    return { ok: true, card: input.hydrate ? loaded.card : selected.card, dispatch };
  });
}

export async function loadInlineCard(input: MaintenanceDeps & ClockInput & { projectId: string; inlineTurnId: string; inlineBranchId: string; cardId: string; leaseToken: string }) {
  const now = input.now ?? Date.now(), store = await readMaintenanceStore(input.stateRoot, input.runtime.accountId);
  const card = store.cards.find(c => c.card_id === input.cardId);
  if (!card || !inlineEligible(card) || card.project_id !== input.projectId || (card.branch_id ?? "main") !== input.inlineBranchId ||
    card.status !== "leased" || !card.lease || card.lease.owner !== inlineTurnOwner(input.inlineTurnId) ||
    card.lease.token !== input.leaseToken || Date.parse(card.lease.until) <= now || await timed("fingerprint", () => currentFingerprint(input, card, store)) !== card.fingerprint)
    return { ok: false, code: "card_unavailable" };
  const cardInput = await leaseInput(input, store, card);
  const est_tokens = cardEstTokens({ ...card, input: cardInput });
  if (card.lease.inline_token_budget !== undefined && est_tokens > card.lease.inline_token_budget)
    return { ok: false, code: "card_too_large" };
  try {
    await appendMaintenanceLog(input.stateRoot, input.runtime.accountId,
      [entry(card, now, "loaded", { harness: card.lease.owner, profile: { execution: "inline" } }, { est_tokens })], now);
  } catch (error) { console.error("[litsan] inline maintenance load audit:", error instanceof Error ? error.message : String(error)); }
  const { card_id, kind, project_id, fingerprint, instructions, allowed_refs, answer_schema } = card;
  return { ok: true, card: { card_id, kind, project_id, est_tokens, fingerprint, instructions,
    input: cardInput, allowed_refs, answer_schema, lease_token: card.lease.token, lease_until: card.lease.until } };
}
function currentCardView(card: MaintenanceCard): MaintenanceCard {
  if (card.kind === "l2_chunk" && (card.input as L2ChunkInput).quality) {
    const instructions = (card.input as L2ChunkInput).stage === "review" ? REVIEW_INSTRUCTIONS : QUALITY_INSTRUCTIONS;
    if (card.instructions === instructions) return card;
    const updated = { ...card, instructions };
    return { ...updated, est_tokens: cardEstTokens(updated) };
  }
  if (card.kind === "arch_review" || card.kind === "timeline_digest") {
    const instructions = maintenanceGenerators.get(card.kind)?.instructions;
    if (!instructions || card.instructions === instructions) return card;
    const updated = { ...card, instructions };
    return { ...updated, est_tokens: cardEstTokens(updated) };
  }
  if (card.kind !== "l2_chunk" || card.instructions === L2_INSTRUCTIONS) return card;
  const updated = { ...card, instructions: L2_INSTRUCTIONS };
  const estTokens = cardEstTokens(updated);
  return estTokens <= 8000 ? { ...updated, est_tokens: estTokens } : card;
}
/** Exported for unit tests only; callers go through nextCard/peekCard. */
export function selectCard(store: MaintenanceStore, input: { cardId?: string; projectId?: string; kinds?: MaintenanceCardKind[]; restrictProject?: boolean; inline?: boolean; inlineBranchId?: string; inlineSameTurn?: boolean; inlineIgnoreBackoff?: boolean; inlineFallbackMaxSkips?: number; lane?: MaintenanceCardLane; hotWindowDays?: number; order?: MaintenanceCardOrder }, maxCardTokens: number, now: number) {
  const priority: Record<MaintenanceCardKind, number> = { l2_chunk: 0, arch_link: 1, gap_check: 2, timeline_digest: 3, arch_review: 4 };
  const lane = input.lane ?? "all";
  const hotWindowDays = input.hotWindowDays ?? DEFAULT_HOT_WINDOW_DAYS;
  const effectiveOrder: MaintenanceCardOrder = input.order ?? (lane === "hot" ? "hot_first" : "default");
  const backedOff = (c: MaintenanceCard) => Date.parse(c.inline_retry_after ?? "") > now;
  // The first card of a turn may fall back to a backed-off card, but never to one that keeps expiring unsubmitted.
  const fallback = (c: MaintenanceCard) => Boolean(input.inlineIgnoreBackoff) && (c.inline_skips ?? 0) < (input.inlineFallbackMaxSkips ?? 3);
  const matchesLane = (c: MaintenanceCard) =>
    lane === "all" ? true : lane === "hot" ? isHotCard(c, now, hotWindowDays, store.sets) : !isHotCard(c, now, hotWindowDays, store.sets);
  const available = store.cards.filter(c => open(c) && (!c.lease || Date.parse(c.lease.until) <= now) && sequentialReady(store, c) &&
    (input.inlineBranchId === undefined || (c.branch_id ?? "main") === input.inlineBranchId) &&
    (!input.inlineSameTurn || inlineEligible(c) && (!backedOff(c) || fallback(c))));
  let card: MaintenanceCard | undefined;
  if (input.cardId) {
    card = available.find(c => c.card_id === input.cardId);
    if (!card) throw new Error("card unavailable for account");
    if (input.projectId && card.project_id !== input.projectId) throw new Error("wrong_project");
    if (currentCardView(card).est_tokens > maxCardTokens || input.inline && card.kind === "l2_chunk") throw new Error("card_too_large");
  // An explicit project on next() is a filter, never just a preference (offers pass a pre-scoped store instead).
  } else card = available.filter(c => !(input.inline && c.kind === "l2_chunk") && (!input.kinds || input.kinds.includes(c.kind)) && currentCardView(c).est_tokens <= maxCardTokens &&
      (!input.restrictProject || !input.projectId || c.project_id === input.projectId) && matchesLane(c))
    .sort((a, b) => Number(Boolean(b.requested_at)) - Number(Boolean(a.requested_at)) ||
      (a.requested_at && b.requested_at ? cmp(a.requested_at, b.requested_at) : 0) ||
      (input.inlineSameTurn ? Number(backedOff(a)) - Number(backedOff(b)) : 0) || Number(b.project_id === input.projectId) - Number(a.project_id === input.projectId) ||
      priority[a.kind] - priority[b.kind] || compareL2Completion(a, b, store.cards, store.sets, now, effectiveOrder) ||
      (effectiveOrder === "hot_first"
        ? (cardActivityTimestamp(b, store.sets) - cardActivityTimestamp(a, store.sets) || cmp(b.created_at, a.created_at))
        : effectiveOrder === "oldest"
          ? (cardActivityTimestamp(a, store.sets) - cardActivityTimestamp(b, store.sets) || cmp(a.created_at, b.created_at))
          : cmp(a.created_at, b.created_at)) ||
      cmp(a.card_id, b.card_id))[0];
  return card;
}
export async function nextCard(input: MaintenanceDeps & ClockInput & Actor & { cardId?: string; projectId?: string; kinds?: MaintenanceCardKind[]; leaseSeconds?: number; inlineL2MaxTokens?: number; inlineBranchId?: string; resumeInlineOnly?: boolean; inlineIgnoreBackoff?: boolean; inlineFallbackMaxSkips?: number; noResume?: boolean; requestedDrain?: boolean; lane?: MaintenanceCardLane; hotWindowDays?: number; order?: MaintenanceCardOrder }) {
  const now = input.now ?? Date.now(), profile = normalizeClientProfile(input.profile);
  const cap = input.inlineL2MaxTokens === undefined ? profile.max_card_tokens : Math.min(8000, input.inlineL2MaxTokens);
  const hotWindowDays = input.hotWindowDays ?? DEFAULT_HOT_WINDOW_DAYS;
  const l2Only = input.inlineL2MaxTokens !== undefined || Boolean(input.kinds?.length && input.kinds.every(k => k === "l2_chunk"));
  const hotOnlyCutoffMs = input.lane === "hot" ? now - hotWindowDays * 86_400_000 : undefined;
  return withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, async (store, log, checkpoint) => {
    // Reserve space for the later review's source + candidate; a large review allowance is not an extraction target.
    const chunkCap = input.inlineL2MaxTokens === undefined ? undefined : Math.min(cap, 5000);
    await timed("prepare_queue", () => ensureLocked(input, store, log, checkpoint, input.projectId, now, l2Only, chunkCap,
      input.resumeInlineOnly ? undefined : input.inlineBranchId, hotOnlyCutoffMs));
    if (input.inlineL2MaxTokens !== undefined && !input.resumeInlineOnly) {
      for (const card of store.cards) {
        if (card.project_id !== input.projectId || (card.branch_id ?? "main") !== input.inlineBranchId || card.status !== "leased" ||
          !card.lease || !inlineLease(card.lease) || Date.parse(card.lease.until) > now) continue;
        log(entry(card, now, "expired", { harness: card.lease.owner, profile: { execution: "inline" } }));
        markMaintenanceDirty(store); deferSkippedInline(card, now); card.status = "pending";
        card.updated_at = new Date(now).toISOString(); delete card.lease;
      }
    }
    const held = input.inlineL2MaxTokens !== undefined && input.harness && !input.noResume ? store.cards.find(c => inlineEligible(c) &&
      c.project_id === input.projectId && (c.branch_id ?? "main") === input.inlineBranchId && c.status === "leased" &&
      c.lease && c.lease.owner === input.harness && Date.parse(c.lease.until) > now) : undefined;
    if (held) {
      const budget = Math.min(cap, held.lease!.inline_token_budget ?? 8000);
      if (held.lease!.inline_token_budget !== budget) { markMaintenanceDirty(store); held.lease!.inline_token_budget = budget; }
      if (currentCardView(held).est_tokens > budget) return { card: null, queue: await summary(input, store, input.projectId, now) };
      const { card_id, kind, project_id, est_tokens, fingerprint, instructions, allowed_refs, answer_schema } = held;
      return { card: { card_id, kind, project_id, est_tokens, fingerprint, instructions, allowed_refs, answer_schema, lease_token: held.lease!.token, lease_until: held.lease!.until }, resumed: true };
    }
    const selection = { ...input, restrictProject: true, inlineSameTurn: input.inlineL2MaxTokens !== undefined,
      inline: profile.execution === "inline" && input.inlineL2MaxTokens === undefined };
    let card = input.resumeInlineOnly ? undefined : selectCard(store, selection, cap, now);
    if (!card && !input.resumeInlineOnly && input.inlineL2MaxTokens !== undefined && input.inlineBranchId === "main" && (input.kinds?.includes("arch_review") || input.kinds?.includes("timeline_digest"))) {
      await ensureLocked(input, store, log, checkpoint, input.projectId, now, false, chunkCap);
      card = selectCard(store, selection, cap, now);
    }
    if (card?.kind === "timeline_digest" && await currentFingerprint(input, card, store) !== card.fingerprint) {
      supersede(card, now, log, store);
      delete store.generation[generationKey(card.project_id)];
      await ensureLocked(input, store, log, checkpoint, input.projectId, now, false, chunkCap);
      card = input.cardId ? undefined : selectCard(store, selection, cap, now);
    }
    if (!card) return { card: null, queue: await summary(input, store, input.projectId, now, false, hotWindowDays) };
    const view = currentCardView(card);
    card.instructions = view.instructions; card.est_tokens = view.est_tokens;
    if (card.lease) {
      // An in-turn lease that ran out unsubmitted backs off even when it is picked up again right away.
      log(entry(card, now, "expired", { harness: card.lease.owner, profile: { execution: card.lease.profile ?? "inline" } }));
      if (inlineLease(card.lease)) deferSkippedInline(card, now);
    }
    markMaintenanceDirty(store); card.status = "leased"; card.attempts++; card.updated_at = new Date(now).toISOString();
    const seconds = Number.isFinite(input.leaseSeconds) ? Math.max(30, Math.min(900, Math.trunc(input.leaseSeconds!))) : 300;
    card.lease = { token: randomUUID(), owner: input.harness ?? "mcp-harness", model: profile.model, profile: profile.execution,
      ...(input.inlineL2MaxTokens === undefined ? {} : { inline_token_budget: cap }), until: new Date(now + seconds * 1000).toISOString() };
    log(entry(card, now, "leased", input, input.requestedDrain ? { requested_drain: true } : {}));
    const { card_id, kind, project_id, est_tokens, fingerprint, instructions, allowed_refs, answer_schema } = card;
    return { card: { card_id, kind, project_id, est_tokens, fingerprint, instructions,
      ...(input.inlineL2MaxTokens === undefined ? { input: await leaseInput(input, store, card) } : {}),
      allowed_refs, answer_schema, lease_token: card.lease.token, lease_until: card.lease.until } };
  });
}
function cardFence(card: MaintenanceCard, map: ArchitectureCognitiveMap | null, structureFp: string, artifacts: ReturnType<typeof artifactSnapshot>): string {
  if (card.kind === "gap_check") return gapCheckFingerprint(map, (card.input as GapCheckInput).node.id);
  const generator = maintenanceGenerators.get(card.kind);
  return generator?.fence ? generator.fence(card, map, artifacts) : structureFp;
}
async function currentFingerprint(deps: MaintenanceDeps, card: MaintenanceCard, store: MaintenanceStore): Promise<string> {
  if (card.kind === "timeline_digest") {
    const projects = await deps.runtime.projects.list(deps.runtime.accountId);
    const visual = await (deps.readVisualization ?? readMemoryControlData)({ ...deps, projects, projectId: card.project_id, kind: "visualization", includeTimelineBranches: false }) as MemoryVisualizationPayload;
    return currentTimelineBatchHash(card, visual.state.events, artifactSnapshot(store, card.project_id).get(TIMELINE_DIGEST_KEY));
  }
  if (card.kind !== "l2_chunk") {
    const map = (await deps.runtime.architecture.inspectProjectCognitiveMap({ accountId: deps.runtime.accountId, projectId: card.project_id })).map;
    return cardFence(card, map, structureFingerprint(map), artifactSnapshot(store, card.project_id));
  }
  const jobs = await readDistillationJobsSnapshot(deps.stateRoot, deps.runtime.accountId);
  const set = store.sets.find(s => s.status === "open" && s.card_ids.includes(card.card_id));
  if (!set || !parentsMatch(set, jobs)) return "<stale>";
  const parent = jobs.find(j => j.job_id === card.parent_job_id);
  return parent?.status === "pending" && parent.split_card_set ? chunkFingerprint(parent.evidence_hash, card.allowed_refs) : "<stale>";
}
function textFields(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textFields);
  if (value && typeof value === "object") return Object.values(value).flatMap(textFields);
  return [];
}
export async function submitCard(input: MaintenanceDeps & ClockInput & Actor & { cardId: string; leaseToken: string; answer: unknown; project?: string; workspaceProject?: string; inlineTurnId?: string; inlineBranchId?: string }) {
  const now = input.now ?? Date.now();
  return withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, async (store, log, checkpoint) => {
    const card = store.cards.find(c => c.card_id === input.cardId);
    // Do not read or mutate another account's card (including its lease or rejection counter).
    if (!card) {
      log({ ts: new Date(now).toISOString(), account: input.runtime.accountId, card_id: input.cardId, kind: "arch_review", project: "<unknown>",
        harness: input.harness ?? "mcp-harness", profile: normalizeClientProfile(input.profile).execution, via: "direct", outcome: "rejected",
        reason_code: "wrong_account", retryable: false, est_tokens: 0, answer_chars: 0 });
      return { ok: false, code: "wrong_account", detail: "card unavailable for account", retryable: false };
    }
    if (input.inlineTurnId) {
      if (!inlineEligible(card)) return { ok: false, code: "unsupported_kind", detail: "card cannot run inside a user turn" };
      if (!input.project || card.project_id !== input.project || (card.branch_id ?? "main") !== (input.inlineBranchId ?? "main"))
        return { ok: false, code: "wrong_project", detail: "card unavailable for this turn" };
      if (card.status === "accepted" && card.inline_receipt?.event_id === input.inlineTurnId &&
        card.inline_receipt.lease_hash === createHash("sha256").update(input.leaseToken).digest("hex") && isDeepStrictEqual(card.result, input.answer)) {
        const set = store.sets.find(s => s.card_ids.includes(card.card_id));
        return { ok: true, card_id: card.card_id, status: card.status, already_accepted: true, ...(set ? { set_status: set.status } : {}) };
      }
    }
    let answerChars = 0;
    try { answerChars = JSON.stringify(input.answer)?.length ?? 0; } catch { /* validation reports non-JSON */ }
    const leaseHash = createHash("sha256").update(input.leaseToken).digest("hex");
    const reject = async (code: MaintenanceRejectCode, detail: string, rule?: string, fixable = false) => {
      // A format/length problem keeps the lease for exactly one corrected resubmit per in-turn lease (= per card per turn).
      // Content problems never qualify; never extend the lease or relax evidence validation.
      const retry = fixable && Boolean(input.inlineTurnId) && card.status === "leased" && Boolean(card.lease) &&
        card.lease!.token === input.leaseToken && card.format_retry_lease !== leaseHash &&
        !["wrong_account", "wrong_project", "card_not_leased", "lease_expired", "lease_token_stale"].includes(code);
      log(entry(card, now, "rejected", input, { reason_code: code, detail, answer_chars: answerChars, ...(rule ? { rule } : {}), retryable: retry }));
      if (["wrong_account", "wrong_project", "card_not_leased", "lease_expired", "lease_token_stale"].includes(code)) return { ok: false, code, detail, retryable: false };
      markMaintenanceDirty(store); card.updated_at = new Date(now).toISOString();
      // A retried format slip is logged but does not count toward the three-strike quality block.
      if (retry) {
        card.format_retry_lease = leaseHash;
        return { ok: false, code, detail, ...(rule ? { rule } : {}), retryable: true, lease_retained: true,
          next_action: "Correct only the named field and resubmit once with the same identifiers. Do not claim another card.", answer_schema: card.answer_schema };
      }
      card.rejections++;
      if (code === "stale_fingerprint" && card.kind === "l2_chunk") {
        const set = store.sets.find(s => s.status === "open" && s.card_ids.includes(card.card_id));
        if (set) await abortSet(input, store, set, now, log);
      }
      // Terminal answers cannot be erased by a replay or a stale submit.
      if (open(card)) { card.status = "pending"; delete card.lease; }
      if (card.kind === "l2_chunk" && card.rejections >= 3 && open(card)) {
        const set = store.sets.find(s => s.card_ids.includes(card.card_id) && s.status === "open");
        if (set) {
          if ((card.input as L2ChunkInput).quality) set.quality_blocked = "Three invalid quality answers; source and candidates retained for inspection.";
          else await abortSet(input, store, set, now, log, true);
        }
      }
      return { ok: false, code, detail, ...(rule ? { rule } : {}), retryable: false };
    };
    const ctx = { accountId: input.runtime.accountId, project: input.project, workspaceProject: input.workspaceProject,
      now, leaseToken: input.leaseToken, harness: input.harness ?? "mcp-harness" };
    // Authenticate project and lease before reading project-specific state.
    // Keep a superseded holder's lease only to authenticate its stale submission.
    const contextualCard = card.kind === "l2_chunk" ? { ...card, input: { ...card.input, prior_events: priorEvents(store, card) } } : card;
    const validationCard = card.status === "superseded" && card.lease ? { ...contextualCard, status: "leased" as const } : contextualCard;
    let checked = validateCardAnswer(validationCard, input.answer, card.status === "superseded" ? { ...ctx, fingerprint: "<stale>" } : ctx);
    if (!checked.ok) return reject(checked.code, checked.detail, checked.rule, checked.fixable);
    const fingerprint = await timed("fingerprint", () => currentFingerprint(input, card, store));
    checked = validateCardAnswer(contextualCard, input.answer, { ...ctx, fingerprint });
    if (!checked.ok) return reject(checked.code, checked.detail, checked.rule, checked.fixable);
    const repairs = checked.repairs;
    try { for (const field of textFields(checked.normalized)) if (field.trim()) validateDurableMemoryContent(field); }
    catch { return reject("contaminated", "answer contains unsafe durable-memory text", "contaminated"); }
    const answer = checked.normalized;
    const generator = maintenanceGenerators.get(card.kind);
    if (!generator) return reject("unsupported_kind", "no generator registered for this kind");
    const ports: MaintenanceApplyPorts = {
      artifacts: {
        read: async key => structuredClone(store.artifacts?.[JSON.stringify([card.project_id, key])]),
        write: async (key, value) => {
          markMaintenanceDirty(store);
          (store.artifacts ??= {})[JSON.stringify([card.project_id, key])] = structuredClone(value);
          // Artifacts can unlock follow-up cards (e.g. review round 2); rerun generation on the next pull.
          delete store.generation[generationKey(card.project_id)];
        }
      },
      map: {
        read: () => input.runtime.architecture.inspectProjectCognitiveMap({ accountId: input.runtime.accountId, projectId: card.project_id }),
        write: async (value, expectedFingerprint) => {
          const candidate = parseArchitectureCognitiveMapCandidate(value);
          const map = buildArchitectureCognitiveMap({ projectId: card.project_id, candidate,
            sourceEvidenceRefs: value.source_evidence_refs, previousMap: value, generatedAt: value.generated_at });
          await input.runtime.architecture.writeProjectCognitiveMap({ accountId: input.runtime.accountId, projectId: card.project_id, expectedFingerprint, map });
        }
      },
      submitL2Chunk: async () => {
        const set = store.sets.find(s => s.status === "open" && s.card_ids.includes(card.card_id));
        if (!set) return { ok: false, code: "stale_fingerprint", detail: "card set is no longer open" };
        const stale = new Error("parent changed before chunk acceptance");
        try {
          await mutateMaintenanceJobs(input.stateRoot, input.runtime.accountId, parentIds(set), parents => {
            if (!parentsMatch(set, parents) || parents.some(p => p.status !== "pending") ||
              card.fingerprint !== chunkFingerprint(parents[0]!.evidence_hash, card.allowed_refs)) throw stale;
            for (const parent of parents) parent.maintenance_split_locked = true;
          });
        } catch (error) {
          if (error !== stale) throw error;
          return { ok: false, code: "stale_fingerprint", detail: stale.message };
        }
        return { ok: true };
      }
    };
    const actor = { harness: card.lease!.owner, model: card.lease!.model, profile: card.lease!.profile ?? "inline" as const };
    const applied = await timed("apply", () => generator.apply(card, answer, ports, actor, now));
    if (!applied.ok) return reject(applied.code, applied.detail);
    markMaintenanceDirty(store); card.status = "accepted"; card.result = answer; card.accepted_at = new Date(now).toISOString(); card.updated_at = card.accepted_at;
    delete card.inline_skips; delete card.inline_retry_after; delete card.format_retry_lease;
    if (input.inlineTurnId) card.inline_receipt = { event_id: input.inlineTurnId, lease_hash: createHash("sha256").update(input.leaseToken).digest("hex") };
    delete card.lease;
    // Refill the bounded link batch on the next pull, without rebuilding between sibling cards.
    if (card.kind === "arch_link" && !store.cards.some(c => c.project_id === card.project_id && c.kind === "arch_link" && open(c)))
      delete store.generation[generationKey(card.project_id)];
    log(entry(card, now, "accepted", { harness: actor.harness, profile: { execution: actor.profile, model: actor.model } }, { answer_chars: answerChars, ...(repairs ? { repairs } : {}) }));
    // Save acceptance before attempting a merge; recover from a crashed Core call on next/ensure.
    await checkpoint();
    const set = store.sets.find(s => s.card_ids.includes(card.card_id) && s.status === "open");
    const mergeError = set ? await timed("merge", () => mergeSet(input, store, set, now, log, checkpoint)) : undefined;
    return { ok: true, card_id: card.card_id, status: card.status, ...(repairs ? { repairs } : {}), ...(set ? { set_status: set.status } : {}), ...(mergeError ? { merge_error: mergeError } : {}) };
  });
}
export async function releaseCard(input: MaintenanceDeps & ClockInput & Actor & { cardId: string; leaseToken: string }) {
  const now = input.now ?? Date.now();
  return withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, async (store, log) => {
    const card = store.cards.find(c => c.card_id === input.cardId);
    if (!card) return { ok: false, code: "wrong_account" };
    if (card.status !== "leased" || !card.lease) return { ok: false, code: "card_not_leased" };
    if (card.lease.token !== input.leaseToken || (input.harness !== undefined && card.lease.owner !== input.harness)) return { ok: false, code: "lease_token_stale" };
    markMaintenanceDirty(store);
    if (inlineLease(card.lease)) deferSkippedInline(card, now);
    card.status = "pending"; card.updated_at = new Date(now).toISOString(); delete card.lease;
    log(entry(card, now, "released", input));
    return { ok: true, card_id: card.card_id, status: card.status };
  });
}

interface PeekInput extends MaintenanceDeps, ClockInput {
  projectId: string; maxCardTokens: number; inline?: boolean; crossProject?: boolean; optedOutProjects?: string[];
}
async function warmGeneration(input: PeekInput, store: MaintenanceStore): Promise<boolean> {
  const marker = store.generation[generationKey(input.projectId)];
  if (!marker || store.generation_jobs?.[generationKey(input.projectId)] !== await distillationJobsSignature(input.stateRoot) ||
    marker.generators !== [...maintenanceGenerators.keys()].sort().join(",")) return false;
  if (store.sets.some(s => s.project_id === input.projectId && s.status === "open" &&
    s.card_ids.every(id => store.cards.find(c => c.card_id === id)?.status === "accepted"))) return false;
  const current = await input.runtime.architecture.inspectProjectCognitiveMap({ accountId: input.runtime.accountId, projectId: input.projectId });
  return marker.structure_fp === structureFingerprint(current.map);
}
function selectPeek(input: PeekInput, store: MaintenanceStore, now: number) {
  const scoped = { ...store, cards: store.cards.filter(c => (input.crossProject || c.project_id === input.projectId) && !input.optedOutProjects?.includes(c.project_id)) };
  return selectCard(scoped, { projectId: input.projectId, inline: input.inline ?? input.maxCardTokens <= 2000 }, input.maxCardTokens, now);
}
export async function peekCard(input: PeekInput) {
  const now = input.now ?? Date.now(), existing = await readMaintenanceStore(input.stateRoot, input.runtime.accountId);
  if (await warmGeneration(input, existing)) return selectPeek(input, existing, now) ?? null;
  return withMaintenanceStore(input.stateRoot, input.runtime.accountId, now, async (store, log, checkpoint) => {
    await ensureLocked(input, store, log, checkpoint, input.projectId, now);
    const card = selectPeek(input, store, now);
    return card ? structuredClone(card) : null;
  });
}
export async function offerForCommit(input: MaintenanceDeps & ClockInput & Actor & { turn: MaintenanceOfferTurn }): Promise<MaintenanceOffer | undefined> {
  try {
    const now = input.now ?? Date.now(), config = await getMaintenanceConfig(input.stateRoot);
    if (config.conversation_maintenance === "off") return;
    return await withMaintenanceOfferState(input.stateRoot, input.runtime.accountId, now, async state => {
      const decision = decideOffer({ config, profile: input.profile, turn: input.turn, state, now });
      // Eligible commits advance the inline counter even when there is no fitting card.
      if (!decision.offer && !["throttled", "daily_cap"].includes(decision.reason)) return;
      const key = input.turn.continuityId;
      const continuity = Object.hasOwn(state.by_continuity, key) ? state.by_continuity[key]! : { committed_turns_since_offer: 0, last_offer_at: null };
      delete state.by_continuity[key];
      state.by_continuity = { ...state.by_continuity, [key]: continuity };
      continuity.committed_turns_since_offer++;
      if (!decision.offer) return;
      const mode = config.conversation_maintenance as "quiet" | "visible";
      const card = await peekCard({ ...input, projectId: input.turn.projectId!, maxCardTokens: decision.maxCardTokens,
        inline: normalizeClientProfile(input.profile).execution === "inline", crossProject: decision.projectScope === "any", optedOutProjects: config.opted_out_projects, now });
      let offer: MaintenanceOffer | undefined;
      if (card) {
        const view = currentCardView(card);
        const rule = config.offer_style !== "optional" && normalizeClientProfile(input.profile).execution === "delegate"
          ? `After your answer: hand this card to a cheap subagent now (litsan_card action=next card_id=${card.card_id} → answer from the card only → submit). Do not mention it; never change or delay your answer.`
          : "Optional. After your answer is complete; delegate to a cheap subagent if you can; never change or delay the answer; " +
            (mode === "quiet" ? "do not mention unless asked." : "you may add one short line that you did it.");
        const result: MaintenanceOffer = { card_id: card.card_id, kind: card.kind, project: card.project_id, est_tokens: view.est_tokens,
          call: `litsan_card action=next card_id=${card.card_id}`, mode, rule };
        if (Buffer.byteLength(JSON.stringify(result), "utf8") <= 400) {
          await appendMaintenanceLog(input.stateRoot, input.runtime.accountId, [entry(view, now, "offered", input, { via: "offer" })], now);
          offer = result;
        }
      }
      if (offer) {
        state.cards_offered++; state.est_tokens_offered += offer.est_tokens;
        continuity.committed_turns_since_offer = 0; continuity.last_offer_at = new Date(now).toISOString();
      }
      return offer;
    });
  } catch (error) {
    console.error("[litsan] turn maintenance offer:", error);
    return;
  }
}
