import { ARCHITECTURE_NODE_KINDS } from "../architecture/node-kinds.js";
import { validateFactCoverage } from "./quality.js";
import type { MaintenanceCard, L2ChunkInput, ArchLinkInput, L2ChunkAnswer, ArchLinkAnswer, GapCheckAnswer, CardValidationResult, MaintenanceRejectCode, MaintenanceRepair } from "../../contracts/maintenance.js";
const fail = (code: MaintenanceRejectCode, detail: string, rule?: string, fixable = false): CardValidationResult =>
  ({ ok: false, code, detail, ...(rule ? { rule } : {}), ...(fixable ? { fixable } : {}) });
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number) => typeof v === "string" && Boolean(v.trim()) && v.length <= max;
const refs = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(r => typeof r === "string" && r.length > 0);
function inlineEvidenceRefs(body: string): string[] {
  return body.split(/\r?\n/u).flatMap(raw => {
    const line = raw.replace(/\*\*/gu, "");
    const marker = /(?:^|\s*\|\s*|\s+)(?:evidence|refs?|证据|引用)\s*[:：]\s*/iu.exec(line);
    const bracket = /\s*\[([^\]]+)\]\s*$/u.exec(line);
    const evidence = marker ? line.slice(marker.index + marker[0].length) : bracket?.[1] ?? "";
    return (evidence.match(/\b(?:l[1-4]|skill|l1-memory|raw-turn):[^\s,;|)\]}\x60*>]+/giu) ?? [])
      .map(ref => ref.replace(/[.:]+$/u, ""));
  });
}
/**
 * Lossless repairs, applied to a copy before validation: an event gains a ref that is already in allowed_refs when
 * (a) its own body cites it inline, or (b) a kept fact the answer maps to that event comes from it. Nothing else is
 * rewritten; refs outside allowed_refs stay a hard ref_not_allowed rejection.
 */
const MARKDOWN_ESCAPABLE = new Set("\\`*_{}[]()#+-.!|>~<\"'");
/**
 * Comparison form for quotes: NFKC, curly quotes to straight, dash variants to "-", "…" to "...", markdown backslash
 * escapes removed and whitespace runs collapsed. starts/ends map each output character back to the source text.
 */
export function quoteComparisonForm(text: string): { form: string; starts: number[]; ends: number[] } {
  let form = ""; const starts: number[] = [], ends: number[] = [];
  const emit = (value: string, start: number, end: number) => { for (const ch of value) { form += ch; starts.push(start); ends.push(end); } };
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!, ch = String.fromCodePoint(code), width = ch.length;
    if (ch === "\\" && i + 1 < text.length && MARKDOWN_ESCAPABLE.has(text[i + 1]!)) { i += 1; continue; }
    if (/\s/u.test(ch)) {
      let j = i; while (j < text.length && /\s/u.test(text[j]!)) j++;
      if (form.length && !form.endsWith(" ")) emit(" ", i, j);
      i = j; continue;
    }
    let value = ch.normalize("NFKC");
    if (/[\u2018\u2019\u201a\u201b\u2032]/u.test(ch)) value = "'";
    else if (/[\u201c\u201d\u201e\u201f\u2033]/u.test(ch)) value = '"';
    else if (/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/u.test(ch)) value = "-";
    else if (ch === "\u2026") value = "...";
    emit(value, i, i + width); i += width;
  }
  return { form, starts, ends };
}
/** The exact source text a non-verbatim quote stands for, when the comparison form matches exactly once. */
export function verbatimQuote(source: string, quote: string): string | undefined {
  if (source.includes(quote)) return quote;
  const target = quoteComparisonForm(quote).form.trim();
  if (!target) return undefined;
  const { form, starts, ends } = quoteComparisonForm(source);
  const first = form.indexOf(target);
  if (first < 0 || form.indexOf(target, first + 1) >= 0) return undefined;
  return source.slice(starts[first], ends[first + target.length - 1]);
}
function repairL2ChunkAnswer(card: MaintenanceCard, answer: Record<string, unknown>): MaintenanceRepair[] {
  const repairs: MaintenanceRepair[] = [];
  const input = card.input as L2ChunkInput | undefined;
  if (input?.quality && Array.isArray(answer.facts)) {
    const sources = [...input.items ?? [], ...input.context_items ?? []];
    answer.facts.forEach((fact, index) => {
      if (!record(fact) || typeof fact.ref !== "string" || typeof fact.field !== "string" || typeof fact.quote !== "string" || !card.allowed_refs.includes(fact.ref)) return;
      const text = (sources.find(s => s.ref === fact.ref) as Record<string, unknown> | undefined)?.[fact.field];
      if (typeof text !== "string" || text.includes(fact.quote)) return;
      const exact = verbatimQuote(text, fact.quote);
      if (exact && exact.length <= 600) { fact.quote = exact; repairs.push({ rule: "quote_from_source", fact: index, ref: fact.ref, field: fact.field }); }
    });
  }
  if (!Array.isArray(answer.events)) return repairs;
  const add = (index: number, ref: string, rule: "event_ref_from_inline_evidence" | "event_ref_from_kept_fact") => {
    const event = answer.events as unknown[], target = event[index];
    if (!record(target) || !refs(target.evidence_refs) || !card.allowed_refs.includes(ref) || target.evidence_refs.includes(ref)) return;
    target.evidence_refs = [...target.evidence_refs, ref]; repairs.push({ rule, event: index, ref });
  };
  answer.events.forEach((event, index) => {
    if (!record(event)) return;
    for (const body of [event.body_en, event.body_zh]) if (typeof body === "string") for (const ref of inlineEvidenceRefs(body)) add(index, ref, "event_ref_from_inline_evidence");
  });
  if ((card.input as L2ChunkInput)?.quality && Array.isArray(answer.facts)) for (const fact of answer.facts) {
    if (!record(fact) || fact.disposition !== "kept" || typeof fact.ref !== "string" || !Array.isArray(fact.events)) continue;
    for (const index of fact.events) if (Number.isInteger(index)) add(index as number, fact.ref, "event_ref_from_kept_fact");
  }
  return repairs;
}
export function validateL2ChunkAnswer(card: MaintenanceCard, submitted: unknown): CardValidationResult {
  if (!record(submitted)) return fail("schema_invalid", "answer must be an object", "answer_not_object", true);
  const answer = structuredClone(submitted);
  const repairs = repairL2ChunkAnswer(card, answer);
  const allowedTop = ["events", "skip_reason", ...((card.input as L2ChunkInput)?.quality ? ["facts"] : [])];
  const extra = Object.keys(answer).filter(k => !allowedTop.includes(k));
  if (extra.length || !Array.isArray(answer.events) || answer.events.length > 3 ||
    (answer.skip_reason !== undefined && !text(answer.skip_reason, 300)) || (!answer.events.length && !text(answer.skip_reason, 300)))
    return fail("schema_invalid", `expected 0-3 events, or events:[] with skip_reason (1-300 chars)${extra.length ? `; unknown fields: ${extra.join(", ")}` : ""}${Array.isArray(answer.events) ? `; received ${answer.events.length} events` : ""}`, "answer_shape", true);
  for (const [index, event] of answer.events.entries()) {
    const at = `events[${index}]`;
    if (!record(event)) return fail("schema_invalid", `${at} must be an object`, "event_fields", true);
    const unknown = Object.keys(event).filter(k => !["date", "title_en", "title_zh", "body_en", "body_zh", "evidence_refs", "continues", "supersedes"].includes(k));
    if (unknown.length) return fail("schema_invalid", `${at} has unknown event fields: ${unknown.join(", ")}`, "event_fields", true);
    if (event.supersedes !== undefined && !text(event.supersedes, 300))
      return fail("schema_invalid", `${at}.supersedes must contain 1-300 characters`, "field_too_long", true);
    const missing = (["title_en", "title_zh", "body_en", "body_zh"] as const).filter(f => typeof event[f] !== "string" || !(event[f] as string).trim());
    if (missing.length) return fail("bilingual_missing", `${at} needs all four bilingual fields (missing: ${missing.join(", ")})`, "bilingual_missing", true);
    if (![event.title_en, event.body_en].every(t => /[A-Za-z]/u.test(t as string)) ||
      ![event.title_zh, event.body_zh].every(t => /[\u3400-\u9fff]/u.test(t as string))) {
      return fail("bilingual_missing", `${at}: English and Chinese text are required in their respective fields`, "bilingual_language", true);
    }
    for (const [field, limit] of [["title_en", 160], ["title_zh", 160], ["body_en", 1200], ["body_zh", 1200]] as const) {
      if (!text(event[field], limit)) return fail("schema_invalid", `${at}.${field} must contain 1-${limit} characters (received ${(event[field] as string).length})`, "field_too_long", true);
    }
    if (typeof event.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(event.date) || !Number.isFinite(Date.parse(event.date)) || new Date(event.date).toISOString().slice(0, 10) !== event.date)
      return fail("schema_invalid", `${at}.date must be a valid YYYY-MM-DD date (received ${JSON.stringify(event.date)})`, "date_invalid", true);
    if (!refs(event.evidence_refs)) return fail("schema_invalid", `${at}.evidence_refs must be a nonempty string array`, "evidence_refs_shape", true);
    const priors = (card.input as L2ChunkInput | undefined)?.prior_events ?? [];
    if (event.continues !== undefined && (typeof event.continues !== "string" || !priors.some(prior => prior.key === event.continues)))
      return fail("schema_invalid", `${at}.continues must name a prior_events key (received ${JSON.stringify(event.continues)}; ${priors.length} prior_events available)`, "continues_unknown", true);
    const outside = event.evidence_refs.filter(r => !card.allowed_refs.includes(r));
    if (outside.length) return fail("ref_not_allowed", `${at} cites refs outside allowed_refs: ${outside.join(", ")}`, "event_ref_not_allowed");
    const eventRefs = event.evidence_refs;
    if (eventRefs.length > 1) {
      // Not auto-repaired: per-claim attribution cannot be derived from prose without guessing which ref supports which sentence.
      const lines = (event.body_en as string).split(/\r?\n/u).filter(line => line.trim());
      const bad = lines.findIndex(line => !/^Atomic fact:/u.test(line.trim()) || !inlineEvidenceRefs(line).length);
      if (bad >= 0) return fail("schema_invalid", `${at}.body_en cites ${eventRefs.length} sources, so every line must be "Atomic fact: ... | Evidence: <refs>" (line ${bad + 1} is not)`, "multi_source_attribution", true);
    }
    const inlineOutside = [event.body_en as string, event.body_zh as string].flatMap(inlineEvidenceRefs).filter(r => !eventRefs.includes(r));
    if (inlineOutside.length) return fail("ref_not_allowed", `${at} body cites refs outside allowed_refs: ${[...new Set(inlineOutside)].join(", ")}`, "inline_ref_not_allowed");
  }
  if ((card.input as L2ChunkInput)?.quality) {
    const error = validateFactCoverage(card, answer as unknown as L2ChunkAnswer);
    if (error) return fail("schema_invalid", error.detail, error.rule, error.fixable);
  }
  return { ok: true, normalized: answer as unknown as L2ChunkAnswer, ...(repairs.length ? { repairs } : {}) };
}
export function validateArchLinkAnswer(card: MaintenanceCard, answer: unknown): CardValidationResult {
  if (!record(answer)) return fail("schema_invalid", "answer must be an object");
  if (answer.no_fit === true) {
    if (!keys(answer, ["no_fit", "reason"]) || !text(answer.reason, 300)) return fail("schema_invalid", "no_fit requires a reason up to 300 chars");
  } else {
    if (!keys(answer, ["links"]) || !Array.isArray(answer.links) || answer.links.length < 1 || answer.links.length > 3) return fail("schema_invalid", "expected 1-3 links");
    const candidates = card.kind === "arch_link" ? (card.input as ArchLinkInput).candidates : [];
    for (const link of answer.links) {
      if (!record(link) || !keys(link, ["architecture_refs", "architecture_level", "change_kind", "confidence"]) || !refs(link.architecture_refs) ||
        !ARCHITECTURE_NODE_KINDS.some(kind => kind === link.architecture_level) || !["add", "refine", "replace", "remove", "reroute"].includes(String(link.change_kind)) ||
        typeof link.confidence !== "number" || !Number.isFinite(link.confidence) || link.confidence < 0 || link.confidence > 1) return fail("schema_invalid", "invalid link fields");
      if (link.architecture_refs.some(id => !candidates.some(n => n.id === id))) return fail("node_not_allowed", "node outside candidates");
      if (link.architecture_refs.some(id => candidates.find(n => n.id === id)!.kind !== link.architecture_level)) return fail("schema_invalid", "level must equal every referenced node kind");
    }
  }
  return { ok: true, normalized: structuredClone(answer) as unknown as ArchLinkAnswer };
}

export function validateGapCheckAnswer(card: MaintenanceCard, answer: unknown): CardValidationResult {
  if (!record(answer) || !keys(answer, ["verdict", "evidence_refs", "confidence", "note"]) ||
    !["supported", "still_gap", "possibly_obsolete"].includes(String(answer.verdict)) ||
    !Array.isArray(answer.evidence_refs) || !answer.evidence_refs.every(r => typeof r === "string" && r.length > 0) ||
    (answer.verdict === "supported" && !answer.evidence_refs.length) ||
    typeof answer.confidence !== "number" || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1 ||
    typeof answer.note !== "string" || answer.note.length > 300) return fail("schema_invalid", "invalid gap verdict, refs, confidence or note");
  if (answer.evidence_refs.some(r => !card.allowed_refs.includes(r))) return fail("ref_not_allowed", "gap ref outside allowed_refs");
  return { ok: true, normalized: structuredClone(answer) as unknown as GapCheckAnswer };
}

// These schemas travel with the card; submit still validates independently.
const string = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const refArray = { type: "array", minItems: 1, items: { type: "string", minLength: 1 } };
export const GAP_CHECK_ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false, required: ["verdict", "evidence_refs", "confidence", "note"], properties: {
    verdict: { enum: ["supported", "still_gap", "possibly_obsolete"] },
    evidence_refs: { type: "array", items: { type: "string", minLength: 1 } },
    confidence: { type: "number", minimum: 0, maximum: 1 }, note: { type: "string", maxLength: 300 }
  }, allOf: [{ if: { properties: { verdict: { const: "supported" } } }, then: { properties: { evidence_refs: { minItems: 1 } } } }]
};
export const L2_ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false, required: ["events"], properties: {
    events: { type: "array", maxItems: 3, items: { type: "object", additionalProperties: false,
      required: ["date", "title_en", "title_zh", "body_en", "body_zh", "evidence_refs"], properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, title_en: string(160), title_zh: string(160), body_en: string(1200), body_zh: string(1200), evidence_refs: refArray } } }, skip_reason: string(300)
  }, allOf: [{ if: { properties: { events: { maxItems: 0 } } }, then: { required: ["skip_reason"] } }]
};
// Continuations are a maintenance-card output extension; keep the shared distill MCP input schema unchanged.
export const L2_CHUNK_ANSWER_SCHEMA = structuredClone(L2_ANSWER_SCHEMA);
const l2ChunkEventProps = (L2_CHUNK_ANSWER_SCHEMA.properties as { events: { items: { properties: Record<string, unknown> } } }).events.items.properties;
l2ChunkEventProps.continues = { type: "string", minLength: 1 };
l2ChunkEventProps.supersedes = string(300);
export const ARCH_LINK_ANSWER_SCHEMA: Record<string, unknown> = { oneOf: [
  { type: "object", additionalProperties: false, required: ["no_fit", "reason"], properties: { no_fit: { const: true }, reason: string(300) } },
  { type: "object", additionalProperties: false, required: ["links"], properties: { links: { type: "array", minItems: 1, maxItems: 3, items: {
    type: "object", additionalProperties: false, required: ["architecture_refs", "architecture_level", "change_kind", "confidence"], properties: {
      architecture_refs: refArray, architecture_level: { enum: ARCHITECTURE_NODE_KINDS }, change_kind: { enum: ["add", "refine", "replace", "remove", "reroute"] }, confidence: { type: "number", minimum: 0, maximum: 1 }
    }
  } } } }
] };
