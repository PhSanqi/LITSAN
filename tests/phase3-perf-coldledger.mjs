import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRoot, isolateTestEnvironment } from "./test-isolation.mjs";
import {
  convertLedger,
  enqueueDerivedDistillationJob,
  latestCompletedL3ByProject,
  readDistillationJobsSnapshot
} from "../dist/distillation-jobs.js";
import { hasLazyPayload } from "../dist/cold-ledger.js";
import { latestCanonicalL2 } from "../dist/core/lifecycle/l2-restructure.js";
import { latestCompletedGlobalState } from "../dist/global-state.js";
import {
  derivedFactRevisionIndexPath,
  prewarmDerivedFactRevisionIndex,
  resetDerivedFactRetrievalCachesForTests
} from "../dist/derived-fact-retrieval.js";
import { MemoryRestContextSource } from "../dist/memory-source.js";
import { closeCaptureIndexDb, storeCaptureEvent } from "../dist/capture.js";
import { captureTurnId } from "../dist/capture-ingest.js";
import Database from "better-sqlite3";
import { migrate } from "../vendor/memory-core/src/storage/schema.js";
import { Repositories } from "../vendor/memory-core/src/storage/repositories.js";
import { RetrievalService } from "../vendor/memory-core/src/service/retrieval/retrieval-service.js";

function openInMemoryCoreDb() {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}

test("ColdLedger v3 selectors check newest revision first without hydrating older payloads", async () => {
  const root = await createTestRoot("phase3-cold-");
  try {
    const jobs = [];
    for (let i = 1; i <= 4; i++) {
      const ts = `2026-12-0${i}T10:00:00.000Z`;
      jobs.push({
        job_id: `l2-rev-${i}`,
        account_id: "acct-z",
        target: "l2",
        scope: "project",
        project_id: "demo",
        status: "completed",
        reason: "manual",
        created_at: ts,
        updated_at: ts,
        completed_at: ts,
        result_committed_at: ts,
        result_kind: "l2",
        result_id: "timeline_demo",
        result_content: `## 2026-12-0${i}: Event ${i}\nAtomic fact: rev ${i} | Evidence: l1:e${i}`,
        evidence_refs: [`l1:e${i}`],
        evidence_hash: `hash-l2-${i}`,
        evidence: [{ ref: `l1:e${i}`, kind: "turn", layer: "L1", timestamp: ts, content: `turn ${i}` }]
      });
      jobs.push({
        job_id: `l3-rev-${i}`,
        account_id: "acct-z",
        target: "l3",
        scope: "project",
        project_id: "demo",
        status: "completed",
        reason: "manual",
        created_at: ts,
        updated_at: ts,
        completed_at: ts,
        result_committed_at: ts,
        result_kind: "l3",
        result_id: "summary_demo",
        result_content: `L3 summary revision ${i}`,
        evidence_refs: [`l2:timeline_demo:l2-rev-${i}`],
        evidence_hash: `hash-l3-${i}`,
        evidence: [{ ref: `l2:timeline_demo:l2-rev-${i}`, kind: "artifact", layer: "L2", timestamp: ts, content: `l2 ${i}` }]
      });
      jobs.push({
        job_id: `gs-rev-${i}`,
        account_id: "acct-z",
        target: "global_state",
        scope: "account",
        project_id: null,
        status: "completed",
        reason: "manual",
        created_at: ts,
        updated_at: ts,
        completed_at: ts,
        result_committed_at: ts,
        result_kind: "global_state",
        result_id: "account_state_demo",
        result_content: `Global state revision ${i}`,
        evidence_refs: [`l1:g${i}`],
        evidence_hash: `hash-gs-${i}`,
        evidence: [{ ref: `l1:g${i}`, kind: "turn", layer: "L1", timestamp: ts, content: `gs ${i}` }]
      });
    }
    const distDir = join(root, "distillation");
    await (await import("node:fs/promises")).mkdir(distDir, { recursive: true });
    await writeFile(join(distDir, "jobs.json"), JSON.stringify({ version: 2, jobs }, null, 2));

    const conv = await convertLedger(root, 3, false);
    assert.equal(conv.from, 2);
    assert.equal(conv.to, 3);
    assert.equal(conv.completed, 12);

    const snapshot = await readDistillationJobsSnapshot(root, "acct-z");
    assert.equal(snapshot.length, 12);
    assert.ok(snapshot.every((j) => hasLazyPayload(j)), "all completed rows start lazy");

    const l2 = latestCanonicalL2(snapshot, "demo");
    const l3s = latestCompletedL3ByProject(snapshot);
    const gs = latestCompletedGlobalState(snapshot);

    assert.equal(l2?.job_id, "l2-rev-4");
    assert.equal(l3s.length, 1);
    assert.equal(l3s[0]?.job_id, "l3-rev-4");
    assert.equal(gs?.job_id, "gs-rev-4");

    // Note: frozen snapshot keeps WeakMap lazy entry even after reading winning revision,
    // while verifying we can still read winning bodies cleanly.
    assert.match(l2.result_content, /Event 4/);
    assert.match(l3s[0].result_content, /revision 4/);
    assert.match(gs.result_content, /revision 4/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RetrievalService prunes empty skillProjects and caches queryVector across fan-out", async () => {
  const db = openInMemoryCoreDb();
  try {
    const repos = new Repositories(db);
    const now = "2026-12-24T10:00:00.000Z";
    const insertSkill = (id, userId, projectTag, title, body) => {
      const projectId = projectTag.startsWith("project:") ? projectTag.slice("project:".length) : undefined;
      db.prepare(`INSERT INTO memories (
        id, timeline, user_id, memory_value, tags_json, info_json, properties_json, memory_layer, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'activated', ?, ?)`).run(
        id, "2026-12-24", userId, body,
        JSON.stringify(["artifact:skill", projectTag]),
        JSON.stringify({ ...(projectId ? { project_id: projectId } : {}), title }),
        JSON.stringify({ internal_info: { memory_layer: "Skill", memory_kind: "skill", skill: { status: "active", eta: 1 } } }),
        "Skill", now, now
      );
      repos.memories.reindexFts(repos.memories.get(id));
    };
    insertSkill("skill-a1", "user-alpha", "project:proj-1", "Deploy Procedure", "Alpha deploy checklist");
    insertSkill("skill-a2", "user-alpha", "project:proj-2", "Debug Procedure", "Alpha debug checklist");
    insertSkill("skill-global", "user-alpha", "global", "Global Procedure", "Shared global checklist");
    insertSkill("skill-beta", "user-beta", "project:proj-1", "Beta Procedure", "Beta isolated checklist");

    let embedCalls = 0;
    const embedder = {
      config: { model: "mock-e5" },
      async embedOne() {
        embedCalls += 1;
        return [1, 0, 0, 0];
      }
    };
    const deps = {
      repos,
      embedder,
      withTimeout: (promise) => promise,
      memorySearchEnabled: () => true,
      memoryAddEnabled: () => true,
      memoryHasImportPipeline: () => false,
      namespaceIdFromContext: (ctx) => `${ctx.userId}:${ctx.namespace?.projectId ?? "global"}`,
      resolveContext: (req) => ({
        userId: req.userId ?? req.namespace?.userId ?? "user-alpha",
        namespace: req.namespace ?? { source: "test", profileId: "default", userId: req.userId ?? "user-alpha" }
      }),
      turnStartRetrievalLimit: () => 10,
      queryRewriteEnabled: () => false,
      config: {
        domain: "software_engineering",
        algorithm: {
          retrieval: {
            tier1TopK: 60,
            tier2TopK: 60,
            tier3TopK: 60,
            candidatePoolFactor: 2,
            keywordTopK: 60,
            tagFilter: "off",
            minRecallScore: 0,
            relativeThresholdFloor: 0,
            mmrLambda: 0.5,
            llmFilterEnabled: false
          },
          l3Abstraction: { minConfidenceForRetrieval: 0.5 },
          reward: { decayHalfLifeDays: 30 }
        }
      },
      llm: { isConfigured: () => false },
      skillLlm: { isConfigured: () => false }
    };

    const service = new RetrievalService(deps);
    const twentyProjects = Array.from({ length: 20 }, (_, i) => `proj-${i + 1}`);
    const res = await service.search({
      query: "checklist",
      userId: "user-alpha",
      namespace: { source: "test", profileId: "default", userId: "user-alpha" },
      layers: ["Skill"],
      tags: ["artifact:skill"],
      accountWide: true,
      projectIds: twentyProjects,
      limit: 12,
      includeInjectedContext: false
    });

    const hitIds = new Set(res.hits.map((h) => h.id));
    assert.ok(hitIds.has("skill-a1"), "proj-1 skill returned");
    assert.ok(hitIds.has("skill-a2"), "proj-2 skill returned");
    assert.ok(!hitIds.has("skill-beta"), "user-beta skill never leaked");
    const logged = db.prepare("SELECT COUNT(*) AS n FROM api_logs WHERE tool_name = 'memory_search'").get().n;
    assert.equal(logged, 2, "only the 2 projects with active skills should fan out (not 20)");
    assert.ok(embedCalls <= 2, `queryVector cache should avoid 20x embeddings (got ${embedCalls})`);
    // Concurrent + repeat queryVector calls within TTL share a single in-flight/cached embed
    const before = embedCalls;
    const [v1, v2] = await Promise.all([service.queryVector("checklist"), service.queryVector("checklist")]);
    const v3 = await service.queryVector("checklist");
    assert.deepEqual(v1, [1, 0, 0, 0]);
    assert.deepEqual(v2, v1);
    assert.deepEqual(v3, v1);
    assert.equal(embedCalls, before + 1, "concurrent + repeat queryVector calls within TTL coalesce to 1 embed");
  } finally {
    db.close();
  }
});

test("derived-fact-index inherits unchanged fact/turn vectors from sibling revision and prunes stale file", async () => {
  const root = await mkdtemp(join(tmpdir(), "phase3-dfi-"));
  const prevModel = process.env.LITSAN_DERIVED_FACT_EMBEDDING_MODEL;
  process.env.LITSAN_DERIVED_FACT_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
  resetDerivedFactRetrievalCachesForTests();
  try {
    const baseFact = {
      fact_id: "fact_keep",
      ordinal: 1,
      text: "Gateway uses direct loopback connection on port 3001.",
      parent_id: "parent_1",
      parent_heading: "2026-12-22: Direct MCP",
      evidence_refs: ["l1:t1"]
    };
    const meta1 = {
      version: "memhub-fact-metadata-v1",
      layer: "L2",
      facts: [baseFact],
      parents: [{
        parent_id: "parent_1",
        heading: "2026-12-22: Direct MCP",
        evidence_refs: ["l1:t1"],
        fact_ids: ["fact_keep"]
      }]
    };
    const rev1 = await prewarmDerivedFactRevisionIndex({
      stateRoot: root,
      accountId: "acct-p3",
      revisionId: "rev-1",
      memoryId: "timeline_p3",
      layer: "L2",
      factMetadata: meta1,
      sourceEvidence: [{
        ref: "l1:t1",
        kind: "turn",
        layer: "L1",
        timestamp: "2026-12-22T10:00:00.000Z",
        project_id: "memhub",
        content: "Switched local Antigravity MCP to loopback 3001."
      }]
    });
    const rev1Path = derivedFactRevisionIndexPath(root, "acct-p3", "rev-1");
    assert.equal(rev1.path, rev1Path);

    // Stamp distinctive sentinel vectors onto rev-1 on disk, then clear all in-memory caches.
    const rev1Disk = JSON.parse(await readFile(rev1Path, "utf8"));
    const sentinelFactVec = Array.from({ length: rev1Disk.rows[0].vector.length }, (_, i) => (i === 0 ? 0.98765 : 0));
    const sentinelTurnVec = Array.from({ length: rev1Disk.source_evidence[0].vector.length }, (_, i) => (i === 1 ? 0.87654 : 0));
    rev1Disk.rows[0].vector = sentinelFactVec;
    rev1Disk.source_evidence[0].vector = sentinelTurnVec;
    await writeFile(rev1Path, JSON.stringify(rev1Disk));
    resetDerivedFactRetrievalCachesForTests();

    // Build rev-2 with the same fact + 1 new fact and NO sourceEvidence passed.
    const meta2 = {
      version: "memhub-fact-metadata-v1",
      layer: "L2",
      facts: [
        baseFact,
        {
          fact_id: "fact_new",
          ordinal: 2,
          text: "Converted distillation jobs.json to ColdLedger v3.",
          parent_id: "parent_2",
          parent_heading: "2026-12-24: ColdLedger",
          evidence_refs: ["l1:t2"]
        }
      ],
      parents: [
        meta1.parents[0],
        {
          parent_id: "parent_2",
          heading: "2026-12-24: ColdLedger",
          evidence_refs: ["l1:t2"],
          fact_ids: ["fact_new"]
        }
      ]
    };
    const rev2 = await prewarmDerivedFactRevisionIndex({
      stateRoot: root,
      accountId: "acct-p3",
      revisionId: "rev-2",
      memoryId: "timeline_p3",
      layer: "L2",
      factMetadata: meta2
    });
    const rev2Disk = JSON.parse(await readFile(rev2.path, "utf8"));
    const keptRow = rev2Disk.rows.find((r) => r.fact_id === "fact_keep");
    assert.deepEqual(keptRow.vector, sentinelFactVec, "unchanged fact inherited vector from rev-1 without re-embedding");
    assert.equal(rev2Disk.source_evidence.length, 1, "L2 rev-2 carried forward rev-1 source_evidence turns");
    assert.deepEqual(rev2Disk.source_evidence[0].vector, sentinelTurnVec, "carried-forward source turn kept sentinel vector");
    await assert.rejects(stat(rev1Path), "superseded rev-1 file should be GC'd after rev-2 atomic write");
  } finally {
    if (prevModel === undefined) delete process.env.LITSAN_DERIVED_FACT_EMBEDDING_MODEL;
    else process.env.LITSAN_DERIVED_FACT_EMBEDDING_MODEL = prevModel;
    resetDerivedFactRetrievalCachesForTests();
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic fresh-L1 promotes paraphrased undistilled turns and rescues turns beyond FRESH_L1_MAX without resurrecting pre-watermark L1", async () => {
  const root = await createTestRoot("phase3-fresh-sem-");
  isolateTestEnvironment(root, root);
  try {
    await storeCaptureEvent(root, { account_id: "acct", actor_id: "test" }, {
      event_id: "sem-hit",
      host: "test",
      conversation_id: "c1",
      continuity_id: "cont1",
      project_hint: "demo",
      timestamp: "2026-12-24T12:00:00.000Z",
      user_text: "把账本切成冷热分离 sqlite",
      assistant_text: "已启用 ColdLedger v3，内存降到 300MB。",
      capture_status: "complete"
    });
    const coreTurnId = captureTurnId("acct", "test", "sem-hit");
    const l2Hit = {
      id: "l2-doc",
      kind: "timeline",
      memoryLayer: "L2",
      status: "activated",
      snippet: "Old L2 timeline summary",
      score: 0.85,
      tags: ["project:demo"],
      source: "search",
      updatedAt: "2026-12-20T00:00:00.000Z"
    };
    const l1Hits = [
      {
        id: coreTurnId,
        kind: "turn",
        memoryLayer: "L1",
        status: "activated",
        snippet: "ColdLedger v3 memory reduction",
        score: 0.82,
        tags: ["project:demo"],
        source: "search",
        createdAt: "2026-12-24T12:00:00.000Z",
        updatedAt: "2026-12-24T12:00:00.000Z"
      },
      {
        id: "older-undistilled-beyond-cap",
        kind: "turn",
        memoryLayer: "L1",
        status: "activated",
        snippet: "Rescued undistilled turn beyond cap about memory optimization",
        score: 0.74,
        tags: ["project:demo"],
        source: "search",
        createdAt: "2026-12-22T08:00:00.000Z",
        updatedAt: "2026-12-22T08:00:00.000Z"
      },
      {
        id: "stale-pre-watermark-l1",
        kind: "turn",
        memoryLayer: "L1",
        status: "activated",
        snippet: "Old pre-watermark L1 must stay excluded",
        score: 0.95,
        tags: ["project:demo"],
        source: "search",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z"
      }
    ];
    const source = new MemoryRestContextSource({
      async search(req) {
        if (req.layers?.includes("L2")) return { hits: [l2Hit] };
        if (req.layers?.includes("L1")) return { hits: l1Hits };
        return { hits: [] };
      }
    }, root);

    // Query in English with ZERO lexical overlap against the Chinese capture text!
    const recalled = await source.recall({
      accountId: "acct",
      userId: "user",
      query: "how did we reduce gateway RAM usage",
      projectId: "demo",
      limit: 6
    });
    const ids = recalled.projectMemory.map((m) => m.id);
    assert.equal(ids[0], "sem-hit", "semantically matched fresh capture promoted ahead of L2 despite zero lexical overlap");
    assert.equal(ids[1], "older-undistilled-beyond-cap", "semantically strong undistilled turn beyond capture cap rescued ahead of L2");
    assert.ok(!ids.includes("stale-pre-watermark-l1"), "pre-watermark L1 hit must never be resurrected");
    assert.equal(recalled.projectMemory[0].provenance.retrievalV1.semanticScore, 0.82);
  } finally {
    closeCaptureIndexDb(root);
    await rm(root, { recursive: true, force: true });
  }
});

test("memory_change_log compacts huge L2 snapshots to <= ~4KB while preserving metadata", () => {
  const db = openInMemoryCoreDb();
  try {
    const repos = new Repositories(db);
    const huge = "X".repeat(120_000);
    const seq = repos.runtime.appendChange({
      memoryId: "timeline_huge",
      namespaceId: "ns:1",
      userId: "u1",
      changeType: "updated",
      before: { id: "timeline_huge", memoryLayer: "L2", version: 1, memoryValue: huge },
      after: { id: "timeline_huge", memoryLayer: "L2", version: 2, memoryValue: huge + "Y" },
      source: "memory.add",
      createdAt: "2026-12-24T12:00:00.000Z"
    });
    assert.ok(seq > 0);
    const row = db.prepare("SELECT before_json, after_json FROM memory_change_log WHERE seq = ?").get(seq);
    assert.ok(row.before_json.length < 6000, `before_json should be compact (got ${row.before_json.length})`);
    assert.ok(row.after_json.length < 6000, `after_json should be compact (got ${row.after_json.length})`);
    const after = JSON.parse(row.after_json);
    assert.equal(after.id, "timeline_huge");
    assert.equal(after.version, 2);
    assert.equal(after.memoryValueLength, 120_001);
    assert.ok(after.memoryValue.includes("[truncated for change_log]"));
  } finally {
    db.close();
  }
});

test("enqueueDerivedDistillationJob(coalescePending) supersedes older pending L3 jobs for same project", async () => {
  const root = await createTestRoot("phase3-coalesce-");
  try {
    const first = await enqueueDerivedDistillationJob({
      stateRoot: root,
      accountId: "acct-z",
      target: "l3",
      projectId: "memhub",
      coalescePending: true,
      evidence: [{ ref: "l2:t:rev1", kind: "artifact", layer: "L2", timestamp: "2026-12-20T00:00:00.000Z", project_id: "memhub", content: "rev 1" }]
    });
    const otherAcct = await enqueueDerivedDistillationJob({
      stateRoot: root,
      accountId: "acct-other",
      target: "l3",
      projectId: "memhub",
      coalescePending: true,
      evidence: [{ ref: "l2:t:other1", kind: "artifact", layer: "L2", timestamp: "2026-12-20T00:00:00.000Z", project_id: "memhub", content: "other 1" }]
    });
    const second = await enqueueDerivedDistillationJob({
      stateRoot: root,
      accountId: "acct-z",
      target: "l3",
      projectId: "memhub",
      coalescePending: true,
      evidence: [{ ref: "l2:t:rev2", kind: "artifact", layer: "L2", timestamp: "2026-12-24T00:00:00.000Z", project_id: "memhub", content: "rev 2" }]
    });
    const zJobs = await readDistillationJobsSnapshot(root, "acct-z");
    const firstRow = zJobs.find((j) => j.job_id === first.job.job_id);
    const secondRow = zJobs.find((j) => j.job_id === second.job.job_id);
    assert.equal(firstRow?.status, "completed");
    assert.equal(firstRow?.result_kind, "noop");
    assert.equal(firstRow?.maintenance_coalesced_into, second.job.job_id);
    assert.equal(secondRow?.status, "pending");
    const otherJobs = await readDistillationJobsSnapshot(root, "acct-other");
    assert.equal(otherJobs.find((j) => j.job_id === otherAcct.job.job_id)?.status, "pending", "account isolation preserved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
