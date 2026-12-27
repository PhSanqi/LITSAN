import type { AccountId } from "./contracts/identity.js";
import type { MemoryViewerReader } from "./core/ports/memory.js";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { listCaptureEvents } from "./capture.js";
import {
  attachExactDistillationEvidenceRefs,
  distillationRevisionBody
} from "./distillation-contract.js";
import type { ContextItem } from "./context-capsule.js";
import type { DistilledFactMetadataSet } from "./contracts/distillation.js";
import { extractDistilledFactMetadata, factProjectStorageIds, filterFactMetadataEvidence, verifiedFactEvidenceRefs, type FactProjectReader } from "./fact-metadata.js";

import {
  distillationResultTimestamp,
  readDistillationJobsSnapshot,
  type DistillationEvidenceItem,
  type JobView
} from "./distillation-jobs.js";
import { tokenizeRetrievalText } from "./retrieval-ranker.js";

export interface MemoryHydrationDeps {
  accountId: AccountId;
  memoryClient: MemoryViewerReader;
  projects?: FactProjectReader;
}

export interface HydratedMemoryEvidence {
  evidence_ref: string;
  layer: "L1" | "L2" | "L3" | "L4" | "GlobalState";
  memory_id: string;
  revision_id?: string;
  project_id: string | null;
  title: string;
  content: string;
  committed_at: string;
  source_conversation_id?: string;
  source_evidence_refs: string[];
  fact_metadata?: DistilledFactMetadataSet;
  estimated_tokens: number;
}

export interface MemoryHydrationTelemetrySummary {
  evidence_ref: string;
  hydrations: number;
  total_estimated_tokens: number;
  last_hydrated_at: string | null;
}

export interface MemoryWhyEvidenceItem {
  evidence_ref: string;
  layer: string | null;
  timestamp: string;
  project_id: string | null;
  title: string | null;
  content_preview: string;
  matched_terms: string[];
}

const MAX_EXACT_REVISION_HYDRATION_CACHE = 256;
const exactRevisionHydrationCache = new Map<string, Promise<HydratedMemoryEvidence>>();

interface MemoryHydrationEvent {
  event_id: string;
  evidence_ref: string;
  layer: HydratedMemoryEvidence["layer"];
  project_id: string | null;
  estimated_tokens: number;
  timestamp: string;
}

export async function hydrateMemoryEvidence(input: {
  stateRoot: string;
  accountId: string;
  evidenceRef: string;
  projects?: FactProjectReader;
}): Promise<HydratedMemoryEvidence> {
  const ref = input.evidenceRef.trim();
  const l1 = /^l1:(.+)$/.exec(ref);
  if (l1) {
    const eventId = l1[1];
    const event = (await listCaptureEvents(input.stateRoot, input.accountId)).find((item) => item.event_id === eventId);
    if (!event) throw new Error(`L1 evidence not found: ${ref}`);
    const content = [
      event.user_text ? `user: ${event.user_text}` : "",
      event.assistant_text ? `assistant: ${event.assistant_text}` : "",
      event.reasoning_summary ? `reasoning_summary: ${event.reasoning_summary}` : "",
      event.tool_summary ? `tool_summary: ${event.tool_summary}` : ""
    ].filter(Boolean).join("\n");
    if (!content) throw new Error(`L1 evidence has no memory-visible content: ${ref}`);
    return {
      evidence_ref: ref,
      layer: "L1",
      memory_id: event.event_id,
      project_id: event.project_hint ?? null,
      title: `L1 · ${event.event_id}`,
      content,
      committed_at: event.timestamp,
      source_conversation_id: event.conversation_id,
      source_evidence_refs: [],
      estimated_tokens: estimateTokens(content)
    };
  }

  const versioned = /^(l2|l3|l4|global_state):([^:]+):([^:]+)$/.exec(ref);
  if (!versioned) throw new TypeError("evidence_ref must be l1:<event-id>, l2/l3/l4:<memory-id>:<revision-id>, or global_state:<artifact-id>:<revision-id>");
  const prefix = versioned[1]! as "l2" | "l3" | "l4" | "global_state";
  const memoryId = versioned[2]!;
  const revisionId = versioned[3]!;
  const cacheKey = `${resolve(input.stateRoot)}\u0000${input.accountId}\u0000${ref}`;
  const cached = exactRevisionHydrationCache.get(cacheKey);
  if (cached) return cached;
  const pending = hydrateExactRevision(input, ref, prefix, memoryId, revisionId).catch((error) => {
    exactRevisionHydrationCache.delete(cacheKey);
    throw error;
  });
  exactRevisionHydrationCache.set(cacheKey, pending);
  while (exactRevisionHydrationCache.size > MAX_EXACT_REVISION_HYDRATION_CACHE) {
    const oldest = exactRevisionHydrationCache.keys().next().value as string | undefined;
    if (!oldest) break;
    exactRevisionHydrationCache.delete(oldest);
  }
  return pending;
}

async function hydrateExactRevision(
  input: { stateRoot: string; accountId: string; evidenceRef: string; projects?: FactProjectReader },
  ref: string,
  prefix: "l2" | "l3" | "l4" | "global_state",
  memoryId: string,
  revisionId: string
): Promise<HydratedMemoryEvidence> {
  const jobs = await readDistillationJobsSnapshot(input.stateRoot, input.accountId, true);
  const job = jobs.find((candidate) =>
    candidate.job_id === revisionId &&
    candidate.status === "completed" &&
    candidate.target === prefix &&
    candidate.result_kind === prefix &&
    candidate.result_id === memoryId &&
    Boolean(candidate.result_content?.trim())
  );
  if (!job?.result_content) throw new Error(`exact Memory revision not found: ${ref}`);
  const content = prefix === "global_state" ? job.result_content : distillationRevisionBody(job);
  const layer = prefix === "global_state" ? "GlobalState" : prefix.toUpperCase() as "L2" | "L3" | "L4";
  const projectStorageIds = prefix === "l2"
    ? await factProjectStorageIds(input.projects, input.accountId, job.project_id)
    : [];
  let factMetadata: DistilledFactMetadataSet | undefined;
  if (prefix === "l2" || prefix === "l3") {
    const verifiedRefs = verifiedFactEvidenceRefs({
      kind: prefix,
      accountId: input.accountId,
      projectId: job.project_id,
      projectStorageIds,
      evidence: job.evidence,
      jobs,
      asOf: distillationResultTimestamp(job) ?? job.updated_at
    });
    const persisted = job.result_fact_metadata;
    factMetadata = filterFactMetadataEvidence(
      persisted ?? extractDistilledFactMetadata(prefix, content, prefix === "l3" ? job.evidence_refs : []),
      verifiedRefs
    );
    // Legacy revisions may contain persisted Fact Metadata from an older
    // parser that preserved the facts but failed to bind exact provenance.
    // If verified filtering removes the whole persisted set, retry only from
    // this immutable revision body with the current parser, then apply the
    // exact same evidence verification. This recovers trustworthy legacy
    // provenance without inventing refs or weakening the evidence boundary.
    if (persisted && !factMetadata) {
      factMetadata = filterFactMetadataEvidence(
        extractDistilledFactMetadata(prefix, content, prefix === "l3" ? job.evidence_refs : []),
        verifiedRefs
      );
    }
  }
  return {
    evidence_ref: ref,
    layer,
    memory_id: memoryId,
    revision_id: revisionId,
    project_id: job.project_id,
    title: titleFromContent(content, `${prefix.toUpperCase()} · ${memoryId}`),
    content,
    committed_at: distillationResultTimestamp(job) ?? job.completed_at ?? job.updated_at,
    ...(job.conversation_id ? { source_conversation_id: job.conversation_id } : {}),
    source_evidence_refs: job.evidence_refs.slice(),
    ...(factMetadata ? { fact_metadata: factMetadata } : {}),
    estimated_tokens: estimateTokens(content)
  };
}

export function resetExactRevisionHydrationCacheForTests(): void {
  exactRevisionHydrationCache.clear();
}

export interface MemoryLoadSliceOptions {
  section?: string;
  factId?: string;
  maxChars?: number;
  full?: boolean;
  includeMetadata?: boolean;
}

export interface MemoryLoadSliceResult {
  item: HydratedMemoryEvidence;
  load_view: {
    partial: boolean;
    mode: "full" | "section" | "fact" | "bounded";
    truncated?: boolean;
    window?: "latest_tail" | "head";
    total_chars: number;
    returned_chars: number;
    matched_sections?: string[];
    matched_fact?: {
      fact_id: string;
      text: string;
      parent_heading?: string;
      canonical_time?: unknown;
      supersedes?: unknown;
      evidence_refs: string[];
    };
    available_sections_count?: number;
    available_sections?: string[];
    hint?: string;
  };
}

const DEFAULT_SAFE_LOAD_MAX_CHARS = 24_000;

interface MarkdownSection {
  heading: string;
  level: number;
  text: string;
}

function parseMarkdownSections(content: string): MarkdownSection[] {
  const lines = content.split(/\r?\n/);
  const sections: MarkdownSection[] = [];
  let currentHeading = "";
  let currentLevel = 0;
  let buffer: string[] = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text && currentHeading) {
      sections.push({ heading: currentHeading, level: currentLevel, text });
    }
    buffer = [];
  };
  for (const line of lines) {
    const match = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (match) {
      flush();
      currentLevel = match[1]!.length;
      currentHeading = match[2]!.trim();
      buffer.push(line);
      continue;
    }
    if (currentHeading) buffer.push(line);
  }
  flush();
  return sections;
}

function clipChars(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`, truncated: true };
}

/**
 * Bound or selectively slice an already-hydrated memory revision for tool responses.
 * Prevents oversized L2/L3 documents and internal fact_metadata blobs from flooding
 * agent context while keeping exact revision provenance intact.
 */
export function sliceHydratedMemoryForLoad(
  hydrated: HydratedMemoryEvidence,
  options: MemoryLoadSliceOptions = {}
): MemoryLoadSliceResult {
  const totalChars = hydrated.content.length;
  const baseItem: HydratedMemoryEvidence = options.includeMetadata
    ? { ...hydrated }
    : (() => {
        const { fact_metadata: _omit, ...rest } = hydrated;
        return rest;
      })();

  const sections = parseMarkdownSections(hydrated.content);
  const sectionHeadings = sections.filter((s) => s.level >= 2).map((s) => s.heading);

  if (options.factId) {
    const factId = options.factId.trim();
    const fact = hydrated.fact_metadata?.facts.find((candidate) => candidate.fact_id === factId);
    if (!fact) {
      throw new Error(`fact_id not found in ${hydrated.evidence_ref}: ${factId}`);
    }
    const parentHeading = fact.parent_heading?.trim();
    const parentSection = parentHeading
      ? sections.find((s) => s.heading.normalize("NFKC").toLocaleLowerCase() === parentHeading.normalize("NFKC").toLocaleLowerCase()) ??
        sections.find((s) => s.heading.normalize("NFKC").toLocaleLowerCase().includes(parentHeading.normalize("NFKC").toLocaleLowerCase()))
      : undefined;
    const rawContent = parentSection ? parentSection.text : `Atomic fact: ${fact.text}`;
    const limit = Math.max(500, options.maxChars ?? 12_000);
    const clipped = clipChars(rawContent, limit);
    const sliced: HydratedMemoryEvidence = {
      ...baseItem,
      content: clipped.text,
      estimated_tokens: estimateTokens(clipped.text)
    };
    return {
      item: sliced,
      load_view: {
        partial: true,
        mode: "fact",
        ...(clipped.truncated ? { truncated: true } : {}),
        total_chars: totalChars,
        returned_chars: clipped.text.length,
        ...(parentSection ? { matched_sections: [parentSection.heading] } : {}),
        matched_fact: {
          fact_id: fact.fact_id,
          text: fact.text,
          ...(parentHeading ? { parent_heading: parentHeading } : {}),
          ...(fact.canonical_time ? { canonical_time: fact.canonical_time } : {}),
          ...(fact.supersedes ? { supersedes: fact.supersedes } : {}),
          evidence_refs: fact.evidence_refs.slice()
        }
      }
    };
  }

  if (options.section) {
    const needle = options.section.trim().normalize("NFKC").toLocaleLowerCase();
    const level2Plus = sections.filter((s) => s.level >= 2);
    const pool = level2Plus.length > 0 ? level2Plus : sections;
    let matched = pool.filter((s) => s.heading.normalize("NFKC").toLocaleLowerCase().includes(needle));
    if (matched.length === 0) {
      const terms = tokenizeRetrievalText(needle);
      if (terms.length > 0) {
        matched = pool
          .map((s) => {
            const hay = s.heading.normalize("NFKC").toLocaleLowerCase();
            const hits = terms.filter((term) => hay.includes(term)).length;
            return { section: s, ratio: hits / terms.length, hits };
          })
          .filter((entry) => entry.hits > 0 && entry.ratio >= 0.5)
          .sort((a, b) => b.ratio - a.ratio || b.hits - a.hits)
          .slice(0, 5)
          .map((entry) => entry.section);
      }
    }
    const limit = Math.max(500, options.maxChars ?? 16_000);
    if (matched.length === 0) {
      const recentHeadings = (hydrated.layer === "L2" ? sectionHeadings.slice(-25) : sectionHeadings.slice(0, 25));
      const sliced: HydratedMemoryEvidence = {
        ...baseItem,
        content: "",
        estimated_tokens: 1
      };
      return {
        item: sliced,
        load_view: {
          partial: true,
          mode: "section",
          total_chars: totalChars,
          returned_chars: 0,
          matched_sections: [],
          available_sections_count: sectionHeadings.length,
          available_sections: recentHeadings,
          hint: "No section heading matched. Pick a heading from available_sections or load with fact_id."
        }
      };
    }
    const joined = matched.map((s) => s.text).join("\n\n");
    const clipped = clipChars(joined, limit);
    const sliced: HydratedMemoryEvidence = {
      ...baseItem,
      content: clipped.text,
      estimated_tokens: estimateTokens(clipped.text)
    };
    return {
      item: sliced,
      load_view: {
        partial: true,
        mode: "section",
        ...(clipped.truncated ? { truncated: true } : {}),
        total_chars: totalChars,
        returned_chars: clipped.text.length,
        matched_sections: matched.map((s) => s.heading)
      }
    };
  }

  const effectiveLimit = options.maxChars !== undefined
    ? Math.max(500, options.maxChars)
    : (!options.full && hydrated.layer !== "L1" ? DEFAULT_SAFE_LOAD_MAX_CHARS : undefined);

  if (effectiveLimit !== undefined && totalChars > effectiveLimit) {
    const window: "latest_tail" | "head" = hydrated.layer === "L2" ? "latest_tail" : "head";
    let boundedText: string;
    if (window === "latest_tail") {
      const rawTail = hydrated.content.slice(Math.max(0, totalChars - effectiveLimit));
      const headingBreak = rawTail.search(/\n##\s+/);
      const snapped = headingBreak >= 0 && rawTail.length - headingBreak >= Math.floor(effectiveLimit * 0.4)
        ? rawTail.slice(headingBreak + 1)
        : rawTail;
      boundedText = `…[earlier timeline omitted; total ${totalChars} chars]\n\n${snapped.trimStart()}`;
    } else {
      const rawHead = hydrated.content.slice(0, effectiveLimit);
      const lastHeading = rawHead.lastIndexOf("\n## ");
      const snapped = lastHeading >= Math.floor(effectiveLimit * 0.5) ? rawHead.slice(0, lastHeading) : rawHead;
      boundedText = `${snapped.trimEnd()}\n\n…[remaining content omitted; total ${totalChars} chars]`;
    }
    const previewHeadings = window === "latest_tail" ? sectionHeadings.slice(-20) : sectionHeadings.slice(0, 20);
    const sliced: HydratedMemoryEvidence = {
      ...baseItem,
      content: boundedText,
      estimated_tokens: estimateTokens(boundedText)
    };
    return {
      item: sliced,
      load_view: {
        partial: true,
        mode: "bounded",
        truncated: true,
        window,
        total_chars: totalChars,
        returned_chars: boundedText.length,
        available_sections_count: sectionHeadings.length,
        ...(previewHeadings.length ? { available_sections: previewHeadings } : {}),
        hint: "Document exceeds safe default load limit. Pass section=<heading>, fact_id=<id>, or full=true to load more."
      }
    };
  }

  const fullItem: HydratedMemoryEvidence = {
    ...baseItem,
    estimated_tokens: estimateTokens(baseItem.content)
  };
  return {
    item: fullItem,
    load_view: {
      partial: false,
      mode: "full",
      total_chars: totalChars,
      returned_chars: fullItem.content.length
    }
  };
}

/**
 * Build a small, read-only evidence pack for causal/WHY review.
 *
 * This deliberately does not infer causality and does not persist a second
 * WHY graph. It reuses the immutable distillation evidence already stored in
 * the revision ledger, selects a few query-relevant sources, and leaves the
 * semantic judgement to the connected Harness.
 */
export async function explainMemoryWhy(input: {
  stateRoot: string;
  accountId: string;
  evidenceRef: string;
  query: string;
  maxSources?: number;
}): Promise<Record<string, unknown>> {
  const query = input.query.trim();
  if (!query) throw new TypeError("query is required for WHY review");
  const maxSources = Math.max(1, Math.min(8, Math.trunc(input.maxSources ?? 4)));
  const queryTerms = tokenizeRetrievalText(query).slice(0, 16);
  const root = await hydrateMemoryEvidence({
    stateRoot: input.stateRoot,
    accountId: input.accountId,
    evidenceRef: input.evidenceRef
  });
  const jobs = await readDistillationJobsSnapshot(input.stateRoot, input.accountId, true);
  const rootJob = revisionJobFromRef(jobs, root.evidence_ref);
  const direct = rankWhyEvidence(rootJob?.evidence ?? [], queryTerms).slice(0, maxSources);
  const supporting: Array<{ item: DistillationEvidenceItem; matched: string[] }> = [];
  const seen = new Set(direct.map(({ item }) => item.ref));
  for (const { item } of direct) {
    const sourceJob = revisionJobFromRef(jobs, item.ref);
    if (!sourceJob) continue;
    for (const candidate of rankWhyEvidence(sourceJob.evidence, queryTerms).slice(0, 2)) {
      if (seen.has(candidate.item.ref)) continue;
      seen.add(candidate.item.ref);
      supporting.push(candidate);
      if (supporting.length >= maxSources) break;
    }
    if (supporting.length >= maxSources) break;
  }

  return {
    evidence_ref: root.evidence_ref,
    query,
    root: {
      layer: root.layer,
      project_id: root.project_id,
      title: root.title,
      committed_at: root.committed_at,
      content_preview: whySnippet(root.content, queryTerms, 2400),
      source_evidence_count: root.source_evidence_refs.length
    },
    direct_evidence: direct.map(({ item, matched }) => whyEvidenceItem(item, matched, queryTerms, 900)),
    supporting_evidence: supporting.map(({ item, matched }) => whyEvidenceItem(item, matched, queryTerms, 700)),
    causal_review_contract: {
      classifications: ["direct_reason", "context_supported_candidate", "unknown"],
      direct_reason: "Use only when the source itself explicitly states the reason/cause.",
      context_supported_candidate: "Use when chronology, constraints, or tradeoffs support a causal reading but the source does not explicitly state it; keep it provisional.",
      unknown: "Use when evidence is insufficient, conflicting, or only temporally adjacent.",
      temporal_adjacency_is_not_causality: true,
      preferred_sequence: ["prior_state_or_plan", "trigger", "constraint", "tradeoff", "decision", "execution_or_reversal"]
    },
    persistence: "none",
    note: "This is a bounded evidence view. LITSAN does not store the Harness causal judgement as a new memory layer."
  };
}

export async function recordMemoryHydration(input: {
  stateRoot: string;
  accountId: string;
  item: HydratedMemoryEvidence;
}): Promise<MemoryHydrationTelemetrySummary> {
  const path = telemetryPath(input.stateRoot, input.accountId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const event: MemoryHydrationEvent = {
    event_id: randomUUID(),
    evidence_ref: input.item.evidence_ref,
    layer: input.item.layer,
    project_id: input.item.project_id,
    estimated_tokens: input.item.estimated_tokens,
    timestamp: new Date().toISOString()
  };
  await appendFile(path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  return memoryHydrationTelemetrySummary(input.stateRoot, input.accountId, input.item.evidence_ref);
}

export async function memoryHydrationTelemetrySummary(
  stateRoot: string,
  accountId: string,
  evidenceRef: string
): Promise<MemoryHydrationTelemetrySummary> {
  const events = await readTelemetry(telemetryPath(stateRoot, accountId));
  const matching = events.filter((event) => event.evidence_ref === evidenceRef);
  return {
    evidence_ref: evidenceRef,
    hydrations: matching.length,
    total_estimated_tokens: matching.reduce((sum, event) => sum + event.estimated_tokens, 0),
    last_hydrated_at: matching.at(-1)?.timestamp ?? null
  };
}

function titleFromContent(content: string, fallback: string): string {
  const heading = content.split(/\r?\n/).map((line) => line.trim()).find((line) => /^#{1,3}\s+/.test(line));
  return heading?.replace(/^#{1,3}\s+/, "").trim() || fallback;
}

function revisionJobFromRef(jobs: readonly JobView[], ref: string): JobView | undefined {
  const match = /^(l2|l3|l4|global_state):([^:]+):([^:]+)$/.exec(ref.trim());
  if (!match) return undefined;
  const target = match[1]!;
  const resultId = match[2]!;
  const revisionId = match[3]!;
  return jobs.find((job) =>
    job.job_id === revisionId &&
    job.status === "completed" &&
    job.target === target &&
    job.result_kind === target &&
    job.result_id === resultId
  );
}

function rankWhyEvidence(
  evidence: readonly DistillationEvidenceItem[],
  queryTerms: readonly string[]
): Array<{ item: DistillationEvidenceItem; matched: string[] }> {
  return evidence.map((item) => {
    const text = evidenceText(item).normalize("NFKC").toLocaleLowerCase();
    const matched = queryTerms.filter((term) => text.includes(term));
    return { item, matched };
  }).sort((left, right) =>
    right.matched.length - left.matched.length ||
    right.item.timestamp.localeCompare(left.item.timestamp) ||
    left.item.ref.localeCompare(right.item.ref)
  );
}

function whyEvidenceItem(
  item: DistillationEvidenceItem,
  matched: string[],
  queryTerms: readonly string[],
  maxChars: number
): MemoryWhyEvidenceItem {
  return {
    evidence_ref: item.ref,
    layer: item.layer ?? null,
    timestamp: item.timestamp,
    project_id: item.project_id ?? null,
    title: item.title ?? null,
    content_preview: whySnippet(evidenceText(item), queryTerms, maxChars),
    matched_terms: matched
  };
}

function evidenceText(item: DistillationEvidenceItem): string {
  return [item.content, item.user_text, item.assistant_text, item.reasoning_summary]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n")
    .trim();
}

function whySnippet(value: string, queryTerms: readonly string[], maxChars: number): string {
  const text = value.trim();
  if (text.length <= maxChars) return text;
  const lower = text.normalize("NFKC").toLocaleLowerCase();
  const positions = queryTerms
    .map((term) => lower.indexOf(term))
    .filter((position) => position >= 0);
  const anchor = positions.length > 0 ? Math.min(...positions) : 0;
  const start = Math.max(0, Math.min(text.length - maxChars, anchor - Math.floor(maxChars / 3)));
  const end = Math.min(text.length, start + maxChars);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function estimateTokens(value: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(value, "utf8") / 4));
}

function telemetryPath(stateRoot: string, accountId: string): string {
  const hash = createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 24);
  return join(resolve(stateRoot), "telemetry", `memory-hydration-${hash}.jsonl`);
}

export async function attachExactEvidenceRefsToContext(
  stateRoot: string,
  runtime: MemoryHydrationDeps,
  capsule: { globalMemory: ContextItem[]; projectMemory: ContextItem[] }
): Promise<void> {
  await attachExactDistillationEvidenceRefs({
    stateRoot, accountId: runtime.accountId,
    projects: runtime.projects,
    items: [...capsule.globalMemory, ...capsule.projectMemory],
    readMemory: (id) => runtime.memoryClient.viewerGet(`/api/v1/memory/${encodeURIComponent(id)}`)
  });
}

async function readTelemetry(path: string): Promise<MemoryHydrationEvent[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const value = JSON.parse(line) as Partial<MemoryHydrationEvent>;
      return typeof value.evidence_ref === "string" && typeof value.estimated_tokens === "number" && typeof value.timestamp === "string"
        ? [value as MemoryHydrationEvent]
        : [];
    } catch {
      return [];
    }
  });
}
