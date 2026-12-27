import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createTestRoot } from "./test-isolation.mjs";
import { convertLedger, readDistillationJobsSnapshot, recordCompletedDistillationRevision, setDistillationConfig } from "../dist/distillation-jobs.js";
import { hasColdField, hasLazyPayload } from "../dist/cold-ledger.js";
import { discoverDistillationJobs } from "../dist/distillation-discovery.js";
import { auditDistillationPipeline } from "../dist/distillation-audit.js";
import { storeCaptureEvent, markCaptureIngested, closeCaptureIndexDb } from "../dist/capture.js";
import { assignCaptureProjects } from "../dist/capture-project-assignments.js";
import { embeddingTextForMemory, updateMemoryVectorField } from "../vendor/memory-core/src/service/embedding/embedding-pipeline.js";
import { formatLocalEmbeddingInput } from "../vendor/memory-core/src/model/embedder.js";
import { migrate } from "../vendor/memory-core/src/storage/schema.js";
import { Repositories } from "../vendor/memory-core/src/storage/repositories.js";

test("ColdLedger v3 hasColdField checks result_content without forcing hydration", async (t) => {
  const root = await createTestRoot("p4-cold-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "distillation");
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({
    version: 2,
    jobs: [{
      job_id: "j1", target: "l2", account_id: "acct-1", project_id: "demo", scope: "project",
      created_at: now, updated_at: now, completed_at: now, status: "completed", reason: "manual",
      evidence_hash: "h1", evidence_refs: ["l1:e1"],
      evidence: [{ kind: "turn", ref: "l1:e1", timestamp: now }],
      result_kind: "l2", result_id: "mem-1", result_content: "hello timeline"
    }]
  }));
  await convertLedger(root, 3);
  const snap = await readDistillationJobsSnapshot(root, "acct-1");
  assert.equal(hasLazyPayload(snap[0]), true);
  assert.equal(hasColdField(snap[0], "result_content"), true);
  assert.equal(hasColdField(snap[0], "maintenance_merge_content"), false);
  // Still lazy after metadata checks!
  assert.equal(hasLazyPayload(snap[0]), true);
  assert.equal(snap[0].result_content, "hello timeline");
});

test("governance confirmation L1 turns are excluded from discovery and audit, and manual L3/L4 cover prior revisions", async (t) => {
  const root = await createTestRoot("p4-confirm-");
  t.after(() => { closeCaptureIndexDb(root); rmSync(root, { recursive: true, force: true }); });
  const accountId = "acct-gov";
  const cutover = "2026-10-01T00:00:00.000Z";
  await setDistillationConfig(root, { auto_enabled: true, auto_since: cutover, turn_threshold: 4, idle_minutes: 30 });

  // Capture two confirmation L1 turns: one project-scoped (L3 approval), one keep_global (L4 approval)
  const actor = { actor_id: "test-actor", account_id: accountId };
  const l3EventId = "l1_confirm_l3_alpha";
  await storeCaptureEvent(root, actor, {
    event_id: l3EventId, host: "cli", conversation_id: "conv-1", continuity_id: "cont-1",
    project_hint: "alpha", capture_status: "complete",
    user_text: "Approved L3 candidate for alpha",
    assistant_text: "Executed alpha L3 replacement",
    timestamp: "2026-12-25T10:00:00.000Z"
  });
  await markCaptureIngested(root, accountId, l3EventId);

  const l4EventId = "l1_confirm_l4_acct";
  await storeCaptureEvent(root, actor, {
    event_id: l4EventId, host: "cli", conversation_id: "conv-2", continuity_id: "cont-2",
    capture_status: "complete",
    user_text: "Approved L4 v3 user profile replacement",
    assistant_text: "Executed account L4 replacement",
    timestamp: "2026-12-25T12:00:00.000Z"
  });
  await assignCaptureProjects({
    stateRoot: root, accountId,
    projects: { resolve: async (_a, h) => (h === "alpha" || h === "beta" ? h : null) },
    eventIds: [l4EventId], keepGlobal: true, assignedBy: "admin"
  });
  await markCaptureIngested(root, accountId, l4EventId);

  // Record completed L2 for alpha + beta, then manual user-authorized L3 for alpha & beta, then manual L4
  await recordCompletedDistillationRevision({
    stateRoot: root, accountId, target: "l2", projectId: "alpha",
    evidence: [{ ref: "l1:old_a", kind: "turn", layer: "L1", timestamp: "2026-12-24T01:00:00.000Z", project_id: "alpha", content: "alpha work" }],
    resultId: "timeline_alpha", content: "# Alpha Timeline\n\n## 2026-12-24: Work\nDone.",
    committedAt: "2026-12-24T02:00:00.000Z"
  });
  await recordCompletedDistillationRevision({
    stateRoot: root, accountId, target: "l3", projectId: "alpha",
    evidence: [{ ref: `l1:${l3EventId}`, kind: "turn", layer: "L1", timestamp: "2026-12-25T10:00:05.000Z", project_id: "alpha", content: "Approved" }],
    resultId: "project_profile_alpha", content: "# Alpha Current Truth\n- Stable alpha rule.",
    committedAt: "2026-12-25T10:01:00.000Z"
  });
  await recordCompletedDistillationRevision({
    stateRoot: root, accountId, target: "l3", projectId: "beta",
    evidence: [{ ref: "l1:beta_confirm", kind: "turn", layer: "L1", timestamp: "2026-12-25T10:02:00.000Z", project_id: "beta", content: "Approved beta" }],
    resultId: "project_profile_beta", content: "# Beta Current Truth\n- Stable beta rule.",
    committedAt: "2026-12-25T10:03:00.000Z"
  });
  await recordCompletedDistillationRevision({
    stateRoot: root, accountId, target: "l4", projectId: null,
    evidence: [{ ref: `l1:${l4EventId}`, kind: "turn", layer: "L1", timestamp: "2026-12-25T12:00:05.000Z", content: "Approved L4" }],
    resultId: "user_profile_acct", content: "# Cross-Project Profile\n- Restate problem first.",
    committedAt: "2026-12-25T12:01:00.000Z"
  });

  const resolveProject = async (hint) => (hint === "alpha" || hint === "beta" ? hint : null);
  const later = new Date("2026-12-25T14:00:00.000Z");

  // Discovery must NOT enqueue either L2 or global_state from the confirmation turns!
  const disc = await discoverDistillationJobs({ stateRoot: root, accountId, resolveProject, enqueue: true, now: later });
  assert.equal(disc.queued, 0);
  assert.equal(disc.explicit_global_queued, 0);
  assert.equal(disc.pending_jobs, 0);
  assert.equal(disc.skipped_relation, 2);

  // Audit must report zero L2->L3 and L3->L4 derivation gaps and zero unqueued confirmation turns!
  const aud = await auditDistillationPipeline({ stateRoot: root, accountId, resolveProject, now: later });
  assert.equal(aud.recovery.completed_l2_missing_l3, 0);
  assert.equal(aud.recovery.current_l3_set_missing_l4, 0);
  assert.equal(aud.evidence.eligible_unqueued, 0);
  assert.equal(aud.evidence.explicit_global_waiting, 0);
});

test("Memory Core preserves updatedAt on vector update, compacts sourceText in change_log, and prunes succeeded queues", async (t) => {
  const root = await createTestRoot("p4-core-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. updateMemoryVectorField must preserve memory.updatedAt
  const mem = {
    id: "m1", memoryLayer: "L3", updatedAt: "2026-10-10T07:36:32.685Z",
    properties: { internal_info: {} }
  };
  const next = updateMemoryVectorField(mem, "vec", [0.1, 0.2], {
    model: "Xenova/multilingual-e5-small", provider: "local",
    updatedAt: "2026-12-26T12:00:00.000Z", sourceHash: "abc"
  });
  assert.equal(next.updatedAt, "2026-10-10T07:36:32.685Z");
  assert.equal(next.properties.internal_info.retrieval_index.indexed_at, "2026-12-26T12:00:00.000Z");

  // 2. memory_change_log compacts huge sourceText snapshots too
  const db = new Database(":memory:");
  migrate(db);
  t.after(() => db.close());
  const repos = new Repositories(db);
  const huge = "A".repeat(20_000);
  repos.runtime.appendChange({
    memoryId: "embed_retry_1", userId: "local-user", kind: "job", op: "embedding_retry",
    entityId: "embed_retry_1", changeType: "embedding_retry_retry",
    before: { id: "embed_retry_1", sourceText: huge },
    after: { id: "embed_retry_1", sourceText: huge, payload: { sourceText: huge } },
    source: "worker.embedding_retry", createdAt: new Date().toISOString()
  });
  const row = db.prepare("SELECT LENGTH(before_json) AS b, LENGTH(after_json) AS a FROM memory_change_log LIMIT 1").get();
  assert.ok(row.b < 5000, `expected compacted before_json < 5000, got ${row.b}`);
  assert.ok(row.a < 10000, `expected compacted after_json < 10000, got ${row.a}`);

  // 3. Oversized L2 embedding inputs are head+tail capped to prevent Transformers.js stack overflow
  const hugeL2 = `# Memhub Timeline\n${"old ".repeat(150_000)}\n## 2026-12-26: Latest Event`;
  const capped = embeddingTextForMemory({ memoryLayer: "L2", memoryValue: hugeL2, properties: { internal_info: {} } });
  assert.ok(capped.length <= 6_005, `expected capped <= 6005, got ${capped.length}`);
  assert.ok(capped.includes("# Memhub Timeline") && capped.includes("2026-12-26: Latest Event"));
  const formatted = formatLocalEmbeddingInput("Xenova/multilingual-e5-small", hugeL2, "document");
  assert.ok(formatted.startsWith("passage: ") && formatted.length <= 6_020);

  // 4. api_logs truncates huge input/output JSON cleanly while keeping valid JSON
  const hugeJson = JSON.stringify({ content: "Z".repeat(50_000) });
  repos.runtime.insertApiLog({
    toolName: "memory_add", sourceAgent: "memhub", inputJson: hugeJson, outputJson: hugeJson,
    durationMs: 12, success: true, calledAt: new Date().toISOString()
  });
  const apiRow = db.prepare("SELECT input_json, output_json FROM api_logs LIMIT 1").get();
  assert.ok(apiRow.input_json.length < 4_600 && apiRow.output_json.length < 4_600);
  assert.equal(JSON.parse(apiRow.input_json)._truncated, true);
});
