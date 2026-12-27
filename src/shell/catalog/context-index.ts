// litsan_context detail=index (default since 2026-12-17): a compact map of what memory matched, not the
// memory itself. The agent reads titles, headings and one-line facts, then loads only the entries it needs
// with litsan_memory action=load. Same retrieval as brief; only the packing differs.

type Item = Record<string, unknown>;
type IndexHit = { heading: string; date?: string; score?: number; superseded?: boolean; facts?: string[]; fact_ids?: string[]; evidence?: string[] };
type IndexEntry = {
  ref: string;
  layer: string;
  title: string;
  preview?: string;
  updated?: string;
  stale_days?: number;
  score?: number;
  sections?: string[];
  hits?: IndexHit[];
  load?: string;
};

const MAX_HEADINGS_PER_DOCUMENT = 6;
const MAX_FACTS_PER_HEADING = 3;
const MAX_ENTRIES = 20;
const STALE_WARNING_DAYS = 14;

function clip(text: unknown, max: number): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function lines(content: unknown): string[] {
  return String(content ?? "").split("\n").map(line => line.trim()).filter(line => line && !/^artifact:[0-9a-f]+$/i.test(line));
}

export function titleOf(content: unknown): string {
  const all = lines(content);
  const heading = all.find(line => /^#{1,6}\s/.test(line));
  // Brief previews flatten a document onto one line ("# Title - EN: summary ## Next"): keep the title only.
  const title = (heading ?? all[0] ?? "").replace(/^#{1,6}\s*/, "").split(/\s+(?:-\s*EN:|##\s)/)[0];
  return clip(title, 110);
}

export function sectionsOf(content: unknown, max = 8): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines(content)) {
    const match = /^#{2,4}\s+(.+)$/.exec(line);
    if (!match) continue;
    const heading = clip(match[1], 90);
    if (seen.has(heading)) continue;
    seen.add(heading); out.push(heading);
    if (out.length >= max) break;
  }
  return out;
}

function evidenceIn(text: unknown): string[] {
  return [...new Set(String(text ?? "").match(/\bl1:l1_[A-Za-z0-9_-]+/g) ?? [])].slice(0, 3);
}

function factOf(text: unknown): string {
  // Distilled passages read "Atomic fact: ... | Evidence: refs"; keep only the claim.
  return clip(String(text ?? "").replace(/^Atomic fact:\s*/i, "").replace(/\s*\|\s*Evidence:.*$/s, ""), 120);
}

/** Raw turns behind derived facts arrive as "adaptive:l1:<id>"; they load as plain l1 refs. */
function plainRef(id: string): string {
  return id.replace(/^adaptive:(?=l1:)/, "");
}

function day(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined;
}

function staleDaysFor(layer: string, isoDay: string | undefined, nowMs: number): number | undefined {
  if (!isoDay || !["L3", "L4", "GlobalState", "global_state"].includes(layer)) return undefined;
  const parsed = Date.parse(`${isoDay}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return undefined;
  const days = Math.floor((nowMs - parsed) / 86_400_000);
  return days >= STALE_WARNING_DAYS ? days : undefined;
}

function normalizeScore(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const scaled = value > 1 ? Math.min(1, value / 100) : value;
  return Math.round(scaled * 100) / 100;
}

function assistantPreviewOf(text: string): string | undefined {
  const match = /\bassistant:\s*([\s\S]+)$/i.exec(text);
  if (!match?.[1]) return undefined;
  const cleaned = match[1]
    .replace(/\b(?:reasoning_summary|tool_summary):[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? clip(cleaned, 95) : undefined;
}

export function indexContextPayload(payload: Item, nowMs = Date.now(), options: { sinceDays?: number } = {}): Item {
  const sinceDays = options.sinceDays !== undefined && Number.isFinite(options.sinceDays) && options.sinceDays > 0
    ? Math.trunc(options.sinceDays)
    : undefined;
  const sinceCutoffDay = sinceDays !== undefined ? new Date(nowMs - sinceDays * 86_400_000).toISOString().slice(0, 10) : undefined;
  const entries = new Map<string, IndexEntry>();
  const memoryItems = ["globalMemory", "globalState", "projectMemory"].flatMap(key => Array.isArray(payload[key]) ? payload[key] as Item[] : []);
  const plan = (payload.turnKnowledgePlan ?? {}) as Item;
  const planRefs = ((plan.evidence_on_demand as Item | undefined)?.candidate_evidence_refs as string[] | undefined) ?? [];
  const refFor = (id: string, item?: Item) => (typeof item?.evidenceRef === "string" ? item.evidenceRef as string : undefined) ??
    planRefs.find(ref => ref.startsWith(`l2:${id}:`) || ref.startsWith(`l3:${id}:`) || ref.startsWith(`l4:${id}:`)) ??
    (id.startsWith("l1_") ? `l1:${id}` : id);

  for (const item of memoryItems) {
    const id = String(item.id ?? "");
    if (!id) continue;
    const provenance = (item.provenance ?? {}) as Item;
    const layer = String(provenance.memoryLayer ?? provenance.kind ?? (id.startsWith("l1_") ? "L1" : id.startsWith("account_state") ? "global_state" : "memory"));
    const content = String(item.content ?? "");
    const expandedElsewhere = content.startsWith("Expanded in turnKnowledgePlan");
    const updated = day(item.updatedAt);
    const stale = staleDaysFor(layer, updated, nowMs);
    const userTitle = expandedElsewhere ? "" : titleOf(content);
    const preview = !expandedElsewhere && layer === "L1" && userTitle.length < 40 ? assistantPreviewOf(content) : undefined;
    entries.set(id, {
      ref: refFor(id, item), layer, title: userTitle,
      ...(preview ? { preview } : {}),
      ...(updated ? { updated } : {}),
      ...(stale !== undefined ? { stale_days: stale } : {}),
      ...(!expandedElsewhere && layer !== "L1" && sectionsOf(content).length ? { sections: sectionsOf(content) } : {})
    });
  }

  const cited = new Set<string>();
  for (const planned of [...(plan.required as Item[] | undefined ?? []), ...(plan.supporting as Item[] | undefined ?? [])]) {
    const id = String(planned.id ?? "");
    if (!id) continue;
    if (id.startsWith("adaptive:")) {
      // A raw turn behind a fact: list it once as a loadable turn unless a fact above already cites it.
      const ref = plainRef(id);
      const firstPassage = ((planned.passages as Item[] | undefined) ?? [])[0];
      const text = String(firstPassage?.text ?? "");
      const title = clip(text.replace(/\s+assistant:.*$/is, ""), 110);
      const preview = title.length < 40 ? assistantPreviewOf(text) : undefined;
      const updated = day(firstPassage?.timestamp);
      const score = normalizeScore(firstPassage?.score);
      if (!cited.has(ref) && !entries.has(ref)) {
        entries.set(ref, {
          ref,
          layer: "L1",
          title,
          ...(preview ? { preview } : {}),
          ...(updated ? { updated } : {}),
          ...(score !== undefined ? { score } : {})
        });
      }
      continue;
    }
    const entry = entries.get(id) ?? { ref: refFor(id), layer: String(planned.kind ?? "memory"), title: "" };
    const hits = entry.hits ?? [];
    for (const passage of (planned.passages as Item[] | undefined) ?? []) {
      const heading = clip(passage.heading, 120);
      const fact = factOf(passage.text);
      const evidence = evidenceIn(passage.text);
      const factId = typeof passage.fact_id === "string" && passage.fact_id ? passage.fact_id : undefined;
      const score = normalizeScore(passage.score);
      const superseded = passage.superseded === true;
      const date = !/^\d{4}-\d{2}-\d{2}/.test(heading) ? day(passage.canonical_time) : undefined;
      evidence.forEach(ref => cited.add(ref));
      let hit = hits.find(item => item.heading === heading);
      if (!hit) {
        if (hits.length >= MAX_HEADINGS_PER_DOCUMENT) continue;
        hit = { heading, ...(date ? { date } : {}), ...(score !== undefined ? { score } : {}), ...(superseded ? { superseded: true } : {}) };
        hits.push(hit);
      } else {
        if (score !== undefined && (hit.score === undefined || score > hit.score)) hit.score = score;
        if (date && !hit.date) hit.date = date;
        if (!superseded && hit.superseded) delete hit.superseded;
      }
      if (fact && fact !== heading && (hit.facts?.length ?? 0) < MAX_FACTS_PER_HEADING && !hit.facts?.includes(fact)) {
        hit.facts = [...(hit.facts ?? []), fact];
      }
      if (factId && (hit.fact_ids?.length ?? 0) < MAX_FACTS_PER_HEADING && !hit.fact_ids?.includes(factId)) {
        hit.fact_ids = [...(hit.fact_ids ?? []), factId];
      }
      const refs = [...new Set([...(hit.evidence ?? []), ...evidence])].slice(0, 3);
      if (refs.length) hit.evidence = refs;
    }
    if (hits.length) entry.hits = hits;
    else if (Array.isArray(planned.passages) && planned.passages.length === 0 && (entry.layer === "L2" || entry.layer === "L3")) {
      entries.delete(id);
      continue;
    }
    if (!entry.title) entry.title = clip((planned.passage_headings as string[] | undefined)?.[0] ?? (entry.layer === "L2" ? "Project timeline" : id), 110);
    entries.set(id, entry);
  }
  // Turns already cited as evidence of a listed fact need no separate entry.
  for (const ref of cited) if (entries.get(ref)?.layer === "L1" && !entries.get(ref)?.hits) entries.delete(ref);

  for (const item of Array.isArray(payload.projectArchitecture) ? payload.projectArchitecture as Item[] : []) {
    const id = String(item.id ?? "");
    if (!id || entries.has(id)) continue;
    entries.set(id, { ref: id, layer: "architecture", title: titleOf(item.content), sections: sectionsOf(item.content, 6), load: "litsan_context detail=brief" });
  }
  for (const item of Array.isArray(payload.reusableSkills) ? payload.reusableSkills as Item[] : []) {
    const id = String(item.id ?? "");
    if (!id || entries.has(id)) continue;
    entries.set(id, { ref: id, layer: "skill", title: clip(item.name ?? titleOf(item.content ?? item.description), 140), load: "litsan_skill action=load" });
  }

  const candidates = Array.isArray(payload.projectCandidates) ? payload.projectCandidates as Item[] : [];
  const todos = payload.resolvedProjectId
    ? ((candidates[0]?.relevantTodos as Item[] | undefined) ?? []).filter(todo => todo.status !== "done").slice(0, 5).map(todo => ({ id: todo.id, text: clip(todo.text, 140), status: todo.status }))
    : [];
  const trace = payload.retrievalTrace as Item | undefined;
  const ambiguities = Array.isArray(payload.ambiguities) ? payload.ambiguities : [];
  const list = [...entries.values()]
    .filter(entry => entry.title || entry.hits?.length)
    .filter(entry => !sinceCutoffDay || entry.layer !== "L1" || !entry.updated || entry.updated >= sinceCutoffDay)
    .slice(0, MAX_ENTRIES);

  return {
    mode: "index",
    ...(sinceDays !== undefined ? { since_days: sinceDays } : {}),
    resolvedProjectId: payload.resolvedProjectId ?? null,
    resolutionSource: payload.resolutionSource,
    recallScope: payload.recallScope,
    ...(ambiguities.length ? { ambiguities } : {}),
    ...(payload.clarification ? { clarification: payload.clarification } : {}),
    ...(payload.branchContext ? { branchContext: payload.branchContext } : {}),
    entries: list,
    ...(todos.length ? { todos } : {}),
    ...(!payload.resolvedProjectId && candidates.length
      ? { projectCandidates: candidates.map(candidate => ({ project: candidate.project, name: candidate.name })) } : {}),
    ...(trace?.trace_id ? { retrievalTrace: { trace_id: trace.trace_id } } : {}),
    next: "Load only what you need: litsan_memory action=load evidence_ref=<ref> (for l2/l3/l4 pass section=<heading> or fact_id=<id> to load selectively; l1 loads one turn). " +
      "Check updated/stale_days before trusting older rules; detail=brief returns packed content."
  };
}
