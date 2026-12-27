import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createLitsanRuntime } from '../dist/runtime.js';
import { closeCaptureIndexDb, markCaptureIngested, storeCaptureEvent } from '../dist/capture.js';
import { enqueueDistillationJob, listDistillationJobs, setDistillationConfig } from '../dist/distillation-jobs.js';
import { discoverySkipReason, isAutomationNoiseText } from '../dist/core/lifecycle/distillation-eligibility.js';
import { compareL2Completion, isHotCard, DEFAULT_HOT_WINDOW_DAYS } from '../dist/core/maintenance/cadence.js';
import { validateL2ChunkAnswer } from '../dist/core/maintenance/answers.js';
import { mergeChunkEvents } from '../dist/core/maintenance/merge-l2.js';
import { extractDistilledFactMetadata } from '../dist/fact-metadata.js';
import { nextCard, queueStatus } from '../dist/maintenance-control.js';
import { readMaintenanceStore } from '../dist/maintenance-store.js';
import {
  collectSupersededFactIds,
  queryWantsHistoricalContext,
  recencyMultiplier,
  retrieveDerivedRevisionEvidence
} from '../dist/derived-fact-retrieval.js';
import { indexContextPayload } from '../dist/shell/catalog/context-index.js';
import { drain, modelRunner, parseArgs } from '../scripts/card-worker.mjs';
import { architectureCognitiveMapFingerprint } from '../dist/architecture-cognitive-map.js';
import { createTestRoot, isolateTestEnvironment } from './test-isolation.mjs';

const accountId = 'phase2-hot-refresh-acct';

test('Hot-First and Debt Quarantine lanes isolate historical backlog and prioritize newest turns', async () => {
  const root = await createTestRoot('phase2-lanes-');
  const prevEnv = { ...process.env };
  isolateTestEnvironment(root, root);
  const runtime = createLitsanRuntime({
    accountId,
    controlRoot: root,
    disableArchitecture: true,
    memoryEndpoint: 'http://127.0.0.1:1',
    memoryToken: '',
    source: { platform: 'phase2-test', transport: 'local' }
  });
  runtime.architecture.inspectProjectCognitiveMap = async ({ projectId }) => ({
    projectId, path: '', exists: false, map: null, fingerprint: architectureCognitiveMapFingerprint(null)
  });
  runtime.architecture.getProjectArchitecture = async () => [];
  runtime.architecture.listProjectArchitectureMarkdown = async () => [];

  try {
    await runtime.projects.create(accountId, { projectId: 'alpha', name: 'Alpha', description: 'Hot lane test' });
    await runtime.projects.create(accountId, { projectId: 'beta', name: 'Beta', description: 'Hot lane beta test' });
    await setDistillationConfig(root, { auto_enabled: false });
    const now = Date.parse('2026-12-23T12:00:00Z');
    const addJob = async (id, projectId, isoTime) => {
      const stored = await storeCaptureEvent(root, { account_id: accountId, actor_id: 'test' }, {
        event_id: id,
        host: 'test',
        conversation_id: `conv-${id}`,
        continuity_id: `conv-${id}`,
        project_hint: projectId,
        timestamp: isoTime,
        user_text: `User decision for ${id}`,
        assistant_text: `Assistant response for ${id}`,
        capture_status: 'complete'
      });
      await markCaptureIngested(root, accountId, id);
      return (await enqueueDistillationJob({
        stateRoot: root,
        accountId,
        projectId,
        captures: [stored.event],
        reason: 'manual'
      })).job;
    };

    const debtJob = await addJob('evt_debt_45d', 'alpha', '2026-11-08T10:00:00.000Z');
    const warmJob = await addJob('evt_hot_2d', 'alpha', '2026-12-21T10:00:00.000Z');
    const freshJob = await addJob('evt_hot_2h', 'beta', '2026-12-23T10:00:00.000Z');
    const deps = { stateRoot: root, runtime, harness: 'worker-test', profile: { execution: 'background' } };

    // Dry status reports unmaterialized hot vs debt counts cleanly
    const before = await queueStatus({ ...deps, dry: true, now, hotWindowDays: DEFAULT_HOT_WINDOW_DAYS });
    assert.equal(before.lanes.hot_window_days, 14);
    assert.equal(before.lanes.hot.unmaterialized_l2_jobs, 2);
    assert.equal(before.lanes.debt.unmaterialized_l2_jobs, 1);

    // Hot lane materializes ONLY hot jobs and claims the newest turn first (2h before 2d)
    const first = await nextCard({ ...deps, now, kinds: ['l2_chunk'], lane: 'hot', hotWindowDays: 14 });
    assert.ok(first.card);
    assert.equal(first.card.allowed_refs[0], 'l1:evt_hot_2h');

    // Debt job was NOT materialized when pulling the hot lane
    const storeAfterHot = await readMaintenanceStore(root, accountId);
    assert.equal(storeAfterHot.sets.some(s => s.parent_job_id === debtJob.job_id), false);
    assert.equal(storeAfterHot.sets.some(s => s.parent_job_id === warmJob.job_id), true);
    assert.equal(storeAfterHot.sets.some(s => s.parent_job_id === freshJob.job_id), true);

    // Second hot pull claims the 2-day hot turn, then hot queue is empty while debt remains untouched
    const second = await nextCard({ ...deps, now, kinds: ['l2_chunk'], lane: 'hot', hotWindowDays: 14 });
    assert.ok(second.card);
    assert.equal(second.card.allowed_refs[0], 'l1:evt_hot_2d');

    const third = await nextCard({ ...deps, now, kinds: ['l2_chunk'], lane: 'hot', hotWindowDays: 14 });
    assert.equal(third.card, null);
    assert.equal(third.queue.lanes.debt.unmaterialized_l2_jobs, 1);

    // Debt lane independently drains the 45-day historical job without touching hot cards
    const debt = await nextCard({ ...deps, now, kinds: ['l2_chunk'], lane: 'debt', hotWindowDays: 14 });
    assert.ok(debt.card);
    assert.equal(debt.card.allowed_refs[0], 'l1:evt_debt_45d');
    assert.equal(isHotCard(debt.card, now, 14), false);

    // Verify compareL2Completion hot_first beats aged cards while default retains legacy aged precedence
    const iso = ms => new Date(ms).toISOString();
    const oldCard = { card_id: 'old', kind: 'l2_chunk', status: 'pending', created_at: iso(now - 90 * 3600000), input: { stage: 'extract', items: [{ timestamp: iso(now - 90 * 3600000) }] } };
    const newCard = { card_id: 'new', kind: 'l2_chunk', status: 'pending', created_at: iso(now - 3600000), input: { stage: 'extract', items: [{ timestamp: iso(now - 3600000) }] } };
    const sets = [
      { status: 'open', card_ids: ['old'], created_at: iso(now - 90 * 3600000) },
      { status: 'open', card_ids: ['new'], created_at: iso(now - 3600000) }
    ];
    assert.ok(compareL2Completion(oldCard, newCard, [oldCard, newCard], sets, now, 'default') < 0);
    assert.ok(compareL2Completion(newCard, oldCard, [oldCard, newCard], sets, now, 'hot_first') < 0);
  } finally {
    runtime.dispose();
    closeCaptureIndexDb(root);
    process.env = prevEnv;
    await rm(root, { recursive: true, force: true });
  }
});

test('write-side automation noise skip and optional supersedes flow cleanly into fact metadata', () => {
  const ctx = { autoEnabled: true, autoSince: '2026-01-01T00:00:00Z', ingestedAt: '2026-12-23T00:00:00Z', privacyExcluded: false };
  assert.equal(isAutomationNoiseText('<task-notification>done</task-notification>'), true);
  assert.equal(discoverySkipReason({ user_text: '<task-notification>done</task-notification>', assistant_text: 'ok' }, ctx), 'automation_noise');
  assert.equal(discoverySkipReason({ user_text: '<<autonomous-loop>> tick', assistant_text: 'ok' }, ctx), 'automation_noise');
  assert.equal(discoverySkipReason({ user_text: 'Switch embedding model to multilingual-e5-small', assistant_text: 'Done' }, ctx), undefined);

  const card = {
    card_id: 'c1', kind: 'l2_chunk', account_id: 'a', project_id: 'p', allowed_refs: ['l1:e2'],
    input: { items: [{ ref: 'l1:e2', user_text: 'Switch to multilingual-e5-small', assistant_text: 'Switched.' }] }
  };
  const valid = validateL2ChunkAnswer(card, {
    events: [{
      date: '2026-12-22',
      title_en: 'Switch local embedding model',
      title_zh: '切换本地向量模型',
      body_en: 'Atomic fact: Local embedding model switched to Xenova/multilingual-e5-small | Evidence: l1:e2',
      body_zh: '本地向量模型切换为 Xenova/multilingual-e5-small。',
      evidence_refs: ['l1:e2'],
      supersedes: 'Local embedding model uses Xenova/all-MiniLM-L6-v2'
    }]
  });
  assert.equal(valid.ok, true);

  const baseL2 = [
    '# Project Timeline (memhub)',
    '',
    '## 2026-10-01: Initial embedding setup / 初始向量配置',
    '',
    'Atomic fact: Local embedding model uses Xenova/all-MiniLM-L6-v2 | Evidence: l1:e1',
    '',
    '初始向量模型使用 all-MiniLM-L6-v2。',
    '',
    'Evidence: l1:e1'
  ].join('\n');

  const merged = mergeChunkEvents({
    baseContent: baseL2,
    canonicalTitle: 'Project Timeline (memhub)',
    events: [{ chunkIndex: 0, eventIndex: 0, cardId: 'c1', event: valid.normalized.events[0] }]
  });
  assert.match(merged.content, /Supersedes: Local embedding model uses Xenova\/all-MiniLM-L6-v2/);

  const metadata = extractDistilledFactMetadata('l2', merged.content, ['l1:e1', 'l1:e2']);
  assert.ok(metadata);
  assert.equal(metadata.facts.length, 2);
  const oldFact = metadata.facts.find(f => f.text.includes('all-MiniLM-L6-v2'));
  const newFact = metadata.facts.find(f => f.text.includes('multilingual-e5-small'));
  assert.ok(oldFact && newFact);
  assert.equal(newFact.supersedes?.fact_id, oldFact.fact_id);
});

test('read-side superseded downranking, gentle recency decay, historical bypass, and since_days filter', async () => {
  const root = await createTestRoot('phase2-read-');
  const prevHalfLife = process.env.LITSAN_DERIVED_RECENCY_HALF_LIFE_DAYS;
  const prevFloor = process.env.LITSAN_DERIVED_RECENCY_FLOOR;
  const nowMs = Date.parse('2026-12-23T00:00:00Z');
  try {
    // Verify gentle recency decay math
    assert.equal(recencyMultiplier('2026-12-23', nowMs, { halfLifeDays: 90, floor: 0.82 }), 1);
    const at90d = recencyMultiplier('2026-09-24', nowMs, { halfLifeDays: 90, floor: 0.82 });
    assert.ok(at90d > 0.90 && at90d < 0.92, `expected ~0.91 at 90d, got ${at90d}`);
    assert.equal(queryWantsHistoricalContext('what was the previous embedding model?'), true);
    assert.equal(queryWantsHistoricalContext('2026年10月做了什么配置'), true);
    assert.equal(queryWantsHistoricalContext('local embedding model configuration'), false);

    const content = [
      '# Project Timeline (memhub)',
      '',
      '## 2026-10-01: Old embedding configuration / 旧向量配置',
      '',
      'Atomic fact: Local embedding model configuration uses all-MiniLM-L6-v2 | Evidence: l1:e1',
      '',
      'Evidence: l1:e1',
      '',
      '## 2026-12-20: New embedding configuration / 新向量配置',
      '',
      'Atomic fact: Local embedding model configuration uses multilingual-e5-small | Evidence: l1:e2',
      'Supersedes: Local embedding model configuration uses all-MiniLM-L6-v2',
      '',
      'Evidence: l1:e2'
    ].join('\n');
    const metadata = extractDistilledFactMetadata('l2', content, ['l1:e1', 'l1:e2']);
    const revision = {
      evidence_ref: 'l2:mem-1:rev-1',
      memory_id: 'mem-1',
      revision_id: 'rev-1',
      layer: 'L2',
      project_id: 'memhub',
      content,
      source_evidence_refs: ['l1:e1', 'l1:e2'],
      fact_metadata: metadata
    };
    const superseded = collectSupersededFactIds([revision]);
    assert.equal(superseded.size, 1);

    process.env.LITSAN_DERIVED_RECENCY_HALF_LIFE_DAYS = '90';
    process.env.LITSAN_DERIVED_RECENCY_FLOOR = '0.82';

    const current = await retrieveDerivedRevisionEvidence({
      stateRoot: root,
      accountId,
      query: 'local embedding model configuration',
      revisions: [revision],
      mode: 'lexical',
      nowMs
    });
    assert.equal(current.facts.length, 2);
    assert.match(current.facts[0].text, /multilingual-e5-small/);
    assert.equal(current.facts[0].superseded, undefined);
    assert.match(current.facts[1].text, /all-MiniLM-L6-v2/);
    assert.equal(current.facts[1].superseded, true);
    assert.ok(current.facts[0].score > current.facts[1].score * 1.5);

    // Historical query bypasses recency & superseded penalty so prior state stays close
    const historical = await retrieveDerivedRevisionEvidence({
      stateRoot: root,
      accountId,
      query: 'previous local embedding model configuration',
      revisions: [revision],
      mode: 'lexical',
      nowMs
    });
    const histOld = historical.facts.find(f => f.text.includes('all-MiniLM-L6-v2'));
    const histNew = historical.facts.find(f => f.text.includes('multilingual-e5-small'));
    assert.equal(histOld.score, histNew.score);

    // sinceDays=14 filters out the 2026-10-01 fact completely
    const windowed = await retrieveDerivedRevisionEvidence({
      stateRoot: root,
      accountId,
      query: 'local embedding model configuration',
      revisions: [revision],
      mode: 'lexical',
      sinceDays: 14,
      nowMs
    });
    assert.equal(windowed.facts.length, 1);
    assert.match(windowed.facts[0].text, /multilingual-e5-small/);

    // Index payload surfaces superseded flag and filters old L1 entries under sinceDays
    const indexed = indexContextPayload({
      resolvedProjectId: 'memhub',
      resolutionSource: 'deterministic_binding',
      recallScope: 'global_and_project',
      projectMemory: [
        { id: 'mem-1', evidenceRef: 'l2:mem-1:rev-1', content: 'Expanded in turnKnowledgePlan', updatedAt: '2026-12-20T00:00:00Z', provenance: { memoryLayer: 'L2' } },
        { id: 'l1_old', evidenceRef: 'l1:l1_old', content: 'User: Old turn', updatedAt: '2026-10-01T00:00:00Z', provenance: { memoryLayer: 'L1' } },
        { id: 'l1_new', evidenceRef: 'l1:l1_new', content: 'User: New turn', updatedAt: '2026-12-22T00:00:00Z', provenance: { memoryLayer: 'L1' } }
      ],
      turnKnowledgePlan: {
        supporting: [{
          id: 'mem-1',
          kind: 'L2',
          passages: [{
            heading: '2026-10-01: Old embedding',
            text: 'Atomic fact: Old embedding | Evidence: l1:e1',
            fact_id: 'f1',
            score: 40,
            superseded: true
          }]
        }]
      }
    }, nowMs, { sinceDays: 14 });
    assert.equal(indexed.since_days, 14);
    assert.equal(indexed.entries.some(e => e.ref === 'l1:l1_old'), false);
    assert.equal(indexed.entries.some(e => e.ref === 'l1:l1_new'), true);
    const l2Entry = indexed.entries.find(e => e.layer === 'L2');
    assert.equal(l2Entry.hits[0].superseded, true);

    // When strict filtering (since_days / minFactScore) removes all L2 passages, index drops the empty L2 entry
    const filteredIndex = indexContextPayload({
      resolvedProjectId: 'memhub',
      resolutionSource: 'deterministic_binding',
      recallScope: 'global_and_project',
      projectMemory: [
        { id: 'mem-1', evidenceRef: 'l2:mem-1:rev-1', content: '# Project Timeline (memhub)', updatedAt: '2026-11-07T00:00:00Z', provenance: { memoryLayer: 'L2' } }
      ],
      turnKnowledgePlan: {
        supporting: [{ id: 'mem-1', kind: 'L2', passages: [] }]
      }
    }, nowMs, { sinceDays: 14 });
    assert.equal(filteredIndex.entries.some(e => e.layer === 'L2'), false);
  } finally {
    if (prevHalfLife === undefined) delete process.env.LITSAN_DERIVED_RECENCY_HALF_LIFE_DAYS;
    else process.env.LITSAN_DERIVED_RECENCY_HALF_LIFE_DAYS = prevHalfLife;
    if (prevFloor === undefined) delete process.env.LITSAN_DERIVED_RECENCY_FLOOR;
    else process.env.LITSAN_DERIVED_RECENCY_FLOOR = prevFloor;
    await rm(root, { recursive: true, force: true });
  }
});

test('card-worker supports lane args and OpenAI-compatible API with response_format fallback', async () => {
  const parsed = parseArgs(
    ['--runner', 'openai-compat', '--model', 'deepseek-chat', '--lane', 'hot', '--hot-window-days', '14', '--order', 'hot_first', '--api-base', 'http://127.0.0.1:1234/v1'],
    { LITSAN_CARD_WORKER_API_KEY: 'sk-test-123' }
  );
  assert.equal(parsed.runner, 'openai');
  assert.equal(parsed.model, 'deepseek-chat');
  assert.equal(parsed.lane, 'hot');
  assert.equal(parsed.hotWindowDays, 14);
  assert.equal(parsed.order, 'hot_first');
  assert.equal(parsed.apiKey, 'sk-test-123');
  assert.throws(() => parseArgs(['--runner', 'openai'], {}), /requires --model/);

  // Mock OpenAI-compatible server that rejects response_format on first request and succeeds on fallback
  const received = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    received.push({ auth: req.headers.authorization, url: req.url, body });
    res.setHeader('content-type', 'application/json');
    if (body.response_format) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: 'response_format is not supported by this model' } }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ events: [], skip_reason: 'ephemeral chatter' }) } }]
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const runModel = modelRunner({ runner: 'openai', model: 'test-model', apiBase: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-123' });
    const nextCalls = [];
    const summary = await drain({
      options: { maxCards: 1, maxMinutes: 5, runner: 'openai', model: 'test-model', kinds: ['l2_chunk'], lane: 'hot', hotWindowDays: 14, order: 'hot_first', dryRun: false },
      callTool: async (_tool, args) => {
        nextCalls.push(args);
        if (args.action === 'next') return { card: { card_id: 'c1', lease_token: 'lt1', kind: 'l2_chunk', project_id: 'alpha', instructions: 'x', answer_schema: {}, allowed_refs: ['l1:a'], input: { items: [] } } };
        if (args.action === 'submit') return { ok: true };
        return { ok: true };
      },
      runModel,
      log: () => {}
    });
    assert.equal(summary.accepted, 1);
    assert.equal(nextCalls[0].lane, 'hot');
    assert.equal(nextCalls[0].hot_window_days, 14);
    assert.equal(nextCalls[0].order, 'hot_first');
    assert.equal(received.length, 2);
    assert.equal(received[0].auth, 'Bearer sk-test-123');
    assert.equal(received[0].url, '/v1/chat/completions');
    assert.ok(received[0].body.response_format);
    assert.equal(received[1].body.response_format, undefined);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('memory-core recall_events retention prunes unbounded log growth to 10,000 rows', async () => {
  const { MemoryDb } = await import('../vendor/memory-core/src/storage/db.js');
  const { Repositories } = await import('../vendor/memory-core/src/storage/repositories.js');
  const root = await createTestRoot('phase2-core-prune-');
  const dbPath = `${root}/memory.sqlite`;
  const memoryDb = new MemoryDb({ path: dbPath });
  const db = memoryDb.db;
  try {
    const repos = new Repositories(db);
    const insert = db.prepare(`INSERT INTO recall_events (
      id, user_id, query, query_hash, layers_json, candidate_memory_ids_json,
      injected_memory_ids_json, hit_memory_ids_json, dropped_json, outcome, request_json, created_at
    ) VALUES (?, 'u1', 'q', 'h', '[]', '[]', '[]', '[]', '[]', 'pending', '{}', ?)`);
    const tx = db.transaction(() => {
      for (let i = 0; i < 10050; i += 1) {
        insert.run(`re_${String(i).padStart(5, '0')}`, `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`);
      }
    });
    tx();
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM recall_events').get().c, 10050);
    const deleted = repos.runtime.pruneLogTable('recall_events');
    assert.equal(deleted, 50);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM recall_events').get().c, 10000);
    assert.equal(db.prepare('SELECT id FROM recall_events ORDER BY rowid ASC LIMIT 1').get().id, 're_00050');
    assert.equal(db.prepare('SELECT id FROM recall_events ORDER BY rowid DESC LIMIT 1').get().id, 're_10049');
    repos.runtime.insertRecallEvent({
      id: 're_live_1', userId: 'u1', query: 'q', layers: [], hitMemoryIds: [], request: {}, createdAt: '2026-12-23T00:00:00Z'
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM recall_events').get().c, 10001);
  } finally {
    memoryDb.close();
    await rm(root, { recursive: true, force: true });
  }
});
