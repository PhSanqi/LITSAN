import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextRouter } from "../dist/context-router.js";
import { calibrateSemanticScore, isAutomationNoiseTurn } from "../dist/derived-fact-retrieval.js";
import { sliceHydratedMemoryForLoad } from "../dist/memory-hydration.js";
import { indexContextPayload } from "../dist/shell/catalog/context-index.js";

test("exactProjectMentions matches ASCII aliases in Chinese prose and CJK aliases without ASCII false positives", async () => {
  const projects = {
    async list() {
      return [
        { projectId: "memhub", name: "LITSAN", description: "Memory", aliases: ["litsan", "mem"], state: "active", createdAt: "", updatedAt: "" },
        { projectId: "SolarPlanner", name: "SolarPlanner", description: "Planner", aliases: ["太阳能路线规划"], state: "active", createdAt: "", updatedAt: "" }
      ];
    },
    async resolve(_acc, ref) {
      const low = ref.toLowerCase();
      if (["memhub", "litsan", "mem"].includes(low)) return "memhub";
      if (["solarplanner", "太阳能路线规划"].includes(low)) return "SolarPlanner";
      return null;
    },
    async suggest() { return []; },
    async storageIds(_acc, id) { return [id]; }
  };
  const memory = { async recall() { return { globalMemory: [], globalState: [], projectMemory: [], reusableSkills: [] }; } };
  const router = new ContextRouter(memory, undefined, projects);

  const zhAscii = await router.context({ accountId: "a", userId: "u", query: "最近LITSAN做了什么优化" });
  assert.equal(zhAscii.resolvedProjectId, "memhub");

  const zhCjk = await router.context({ accountId: "a", userId: "u", query: "帮我查一下太阳能路线规划的进展" });
  assert.equal(zhCjk.resolvedProjectId, "SolarPlanner");

  const noFalsePositive = await router.context({ accountId: "a", userId: "u", query: "Check memory allocation overhead" });
  assert.equal(noFalsePositive.resolvedProjectId, null, "ASCII alias 'mem' must not match inside 'memory'");
});

test("sliceHydratedMemoryForLoad supports section, fact_id, metadata omission, and bounded L2 tail", () => {
  const bigSections = Array.from({ length: 40 }, (_, i) =>
    `## 2026-10-${String((i % 28) + 1).padStart(2, "0")}: Event ${i + 1}\n` +
    `- Atomic fact: Fact number ${i + 1} with detail ${"x".repeat(800)}. | Evidence: l1:ev_${i + 1}`
  ).join("\n\n");
  const content = `# Timeline\n\n${bigSections}`;
  const hydrated = {
    evidence_ref: "l2:tl_1:rev_1",
    layer: "L2",
    memory_id: "tl_1",
    revision_id: "rev_1",
    project_id: "memhub",
    title: "Timeline",
    content,
    committed_at: "2026-12-17T00:00:00Z",
    source_evidence_refs: ["l1:ev_1"],
    fact_metadata: {
      version: "fact-metadata-v1",
      layer: "L2",
      parents: [{ parent_id: "p_2", heading: "2026-10-02: Event 2", evidence_refs: ["l1:ev_2"], fact_ids: ["f_2"] }],
      facts: [{ fact_id: "f_2", ordinal: 2, parent_id: "p_2", parent_heading: "2026-10-02: Event 2", text: "Fact number 2", evidence_refs: ["l1:ev_2"] }]
    },
    estimated_tokens: 9999
  };

  // Default bounded load omits fact_metadata and returns latest tail of oversized L2.
  const bounded = sliceHydratedMemoryForLoad(hydrated);
  assert.equal(bounded.item.fact_metadata, undefined);
  assert.equal(bounded.load_view.partial, true);
  assert.equal(bounded.load_view.truncated, true);
  assert.equal(bounded.load_view.window, "latest_tail");
  assert.ok(bounded.item.content.includes("Event 40"), "L2 bounded tail must include latest entries");
  assert.ok(!bounded.item.content.includes("Event 1\n"), "L2 bounded tail omits oldest entries");
  assert.ok(bounded.item.content.length < 26_000);

  // Selective section load.
  const bySection = sliceHydratedMemoryForLoad(hydrated, { section: "Event 2" });
  assert.equal(bySection.load_view.mode, "section");
  assert.ok(bySection.item.content.includes("Event 2"));
  assert.ok(bySection.load_view.matched_sections.some((h) => h.includes("Event 2")));

  // Selective fact_id load.
  const byFact = sliceHydratedMemoryForLoad(hydrated, { factId: "f_2" });
  assert.equal(byFact.load_view.mode, "fact");
  assert.equal(byFact.load_view.matched_fact.fact_id, "f_2");
  assert.ok(byFact.item.content.includes("Event 2"));

  // Explicit full=true returns full content.
  const full = sliceHydratedMemoryForLoad(hydrated, { full: true, includeMetadata: true });
  assert.equal(full.load_view.partial, false);
  assert.equal(full.item.content.length, content.length);
  assert.ok(full.item.fact_metadata);
});

test("indexContextPayload exposes dates, scores, fact_ids, stale_days, and short-L1 assistant previews", () => {
  const nowMs = Date.parse("2026-12-22T00:00:00Z");
  const payload = {
    resolvedProjectId: "memhub",
    resolutionSource: "deterministic_binding",
    recallScope: "global_and_project",
    globalMemory: [{
      id: "u1", evidenceRef: "l4:u1:r1", updatedAt: "2026-11-03T00:00:00Z",
      content: "# Working Profile", provenance: { memoryLayer: "L4" }
    }],
    globalState: [],
    projectMemory: [{
      id: "p1", evidenceRef: "l3:p1:r1", updatedAt: "2026-12-20T00:00:00Z",
      content: "# Fresh Rules", provenance: { memoryLayer: "L3" }
    }],
    turnKnowledgePlan: {
      required: [],
      supporting: [
        {
          kind: "L2", id: "tl1",
          passages: [{ heading: "2026-12-17: Shipped r6", text: "Atomic fact: Pull on demand live. | Evidence: l1:e1", fact_id: "fact_r6", score: 86 }]
        },
        {
          kind: "L1", id: "adaptive:l1:e2",
          passages: [{ text: "user: 继续\nassistant: 已完成向量模型切换并通过回归验证。", timestamp: "2026-12-21T10:00:00Z", score: 78 }]
        }
      ],
      evidence_on_demand: { candidate_evidence_refs: ["l2:tl1:r9"] }
    }
  };
  const index = indexContextPayload(payload, nowMs);
  const byRef = Object.fromEntries(index.entries.map((e) => [e.ref, e]));
  assert.equal(byRef["l4:u1:r1"].stale_days, 49);
  assert.equal(byRef["l3:p1:r1"].stale_days, undefined, "fresh L3 should not carry stale_days");
  assert.equal(byRef["l2:tl1:r9"].hits[0].score, 0.86);
  assert.deepEqual(byRef["l2:tl1:r9"].hits[0].fact_ids, ["fact_r6"]);
  assert.equal(byRef["l1:e2"].updated, "2026-12-21");
  assert.equal(byRef["l1:e2"].score, 0.78);
  assert.match(byRef["l1:e2"].preview, /已完成向量模型切换/);
});

test("calibrateSemanticScore stretches E5 cosine range and isAutomationNoiseTurn filters harness relays", () => {
  assert.equal(calibrateSemanticScore(0.42, "Xenova/all-MiniLM-L6-v2"), 0.42);
  assert.equal(calibrateSemanticScore(0.72, "Xenova/multilingual-e5-small"), 0);
  assert.ok(calibrateSemanticScore(0.90, "Xenova/multilingual-e5-small") > 0.75);
  assert.equal(calibrateSemanticScore(0.96, "Xenova/multilingual-e5-small"), 1);

  assert.equal(isAutomationNoiseTurn("user: <task-notification>\n<task-id>abc</task-id>"), true);
  assert.equal(isAutomationNoiseTurn("user: <side-sessions-event>done"), true);
  assert.equal(isAutomationNoiseTurn("user: <agent-message from=\"x\">hi"), true);
  assert.equal(isAutomationNoiseTurn("user: 帮我优化向量检索"), false);
});
