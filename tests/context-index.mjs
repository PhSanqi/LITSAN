import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexContextPayload, sectionsOf, titleOf } from '../dist/shell/catalog/context-index.js';

const brief = {
  resolvedProjectId: 'alpha', resolutionSource: 'deterministic_binding', recallScope: 'global_and_project', ambiguities: [],
  globalMemory: [{ id: 'user_profile_1', evidenceRef: 'l4:user_profile_1:r1', updatedAt: '2026-11-03T08:00:00Z',
    content: 'artifact:abc123\n# Working Profile / 工作画像 - EN: prefers verifiable evidence over claims and long text', provenance: { memoryLayer: 'L4', tags: ['manual', 'confidence:0.9'] } }],
  globalState: [], reusableSkills: [{ id: 'skill_1', name: 'Release checklist', content: 'x' }],
  projectMemory: [
    { id: 'project_profile_1', evidenceRef: 'l3:project_profile_1:r2', updatedAt: '2026-11-04T00:00:00Z', content: '# Alpha rules\n## Deploy\n## Naming', provenance: { memoryLayer: 'L3' } },
    { id: 'l1_aaa', evidenceRef: 'l1:l1_aaa', updatedAt: '2026-12-12T00:00:00Z', content: 'User: ship the cache fix', provenance: { memoryLayer: 'L1' } }
  ],
  projectArchitecture: [{ id: 'architecture:alpha:1', content: '# ARCHITECTURE.md\n## Topology\n## Storage\n' + 'x'.repeat(4000) }],
  turnKnowledgePlan: {
    required: [],
    supporting: [
      { kind: 'L2', id: 'timeline_1', passage_headings: ['2026-11-02: Chose SQLite'], passages: [
        { heading: '2026-11-02: Chose SQLite', text: 'Atomic fact: SQLite replaces JSON files. | Evidence: l1:l1_bbb', score: 0.9 },
        { heading: '2026-11-02: Chose SQLite', text: 'Atomic fact: WAL mode is required. | Evidence: l1:l1_bbb' },
        { heading: '2026-11-02: Chose SQLite', text: 'Atomic fact: SQLite replaces JSON files. | Evidence: l1:l1_bbb' }] },
      { kind: 'L1', id: 'adaptive:l1:l1_bbb', passages: [{ text: 'user: which store? assistant: SQLite.' }] },
      { kind: 'L1', id: 'adaptive:l1:l1_ccc', passages: [{ text: 'user: why WAL? assistant: concurrency.' }] }],
    evidence_on_demand: { candidate_evidence_refs: ['l2:timeline_1:r9', 'l1:l1_bbb'] }
  },
  projectCandidates: [{ project: 'alpha', name: 'Alpha', relevantTodos: [{ id: 't1', text: 'Add backups', status: 'pending' }, { id: 't2', text: 'Old', status: 'done' }] }],
  retrievalTrace: { trace_id: 'rt_1', candidate_decisions: [{ big: true }] },
  contextBudget: { maxContentBytes: 8000 }, retrievalDiagnostics: { noisy: true }
};

test('index lists loadable refs, grouped facts and titles instead of packed content', () => {
  const index = indexContextPayload(structuredClone(brief));
  assert.equal(index.mode, 'index'); assert.equal(index.resolvedProjectId, 'alpha');
  const byRef = Object.fromEntries(index.entries.map(e => [e.ref, e]));
  assert.equal(byRef['l4:user_profile_1:r1'].title, 'Working Profile / 工作画像');
  assert.deepEqual(byRef['l3:project_profile_1:r2'].sections, ['Deploy', 'Naming']);
  const timeline = byRef['l2:timeline_1:r9'];
  assert.equal(timeline.layer, 'L2'); assert.equal(timeline.hits.length, 1);
  assert.deepEqual(timeline.hits[0].facts, ['SQLite replaces JSON files.', 'WAL mode is required.']);
  assert.deepEqual(timeline.hits[0].evidence, ['l1:l1_bbb']);
  assert.equal(byRef['l1:l1_bbb'], undefined, 'a turn cited by a listed fact is not repeated');
  assert.equal(byRef['l1:l1_ccc'].title, 'user: why WAL?');
  assert.equal(byRef['architecture:alpha:1'].load, 'litsan_context detail=brief');
  assert.equal(byRef.skill_1.load, 'litsan_skill action=load');
  assert.deepEqual(index.todos, [{ id: 't1', text: 'Add backups', status: 'pending' }]);
  assert.deepEqual(index.retrievalTrace, { trace_id: 'rt_1' });
  for (const dropped of ['globalMemory', 'projectMemory', 'turnKnowledgePlan', 'contextBudget', 'retrievalDiagnostics', 'ambiguities']) assert.equal(index[dropped], undefined);
  assert.ok(!JSON.stringify(index).includes('confidence:0.9'), 'system tags are not exposed');
  assert.ok(Buffer.byteLength(JSON.stringify(index)) < Buffer.byteLength(JSON.stringify(brief)) / 2);
  assert.match(index.next, /litsan_memory action=load/);
});

test('unresolved project keeps clarification and slim candidates', () => {
  const index = indexContextPayload({ ...structuredClone(brief), resolvedProjectId: null, clarification: { question: 'Which project?' },
    projectCandidates: [{ project: 'alpha', name: 'Alpha', description: 'long', relevantTodos: [] }] });
  assert.deepEqual(index.clarification, { question: 'Which project?' });
  assert.deepEqual(index.projectCandidates, [{ project: 'alpha', name: 'Alpha' }]);
  assert.equal(index.todos, undefined);
});

test('title and section helpers', () => {
  assert.equal(titleOf('artifact:ff00\n# Title - EN: body ## Next'), 'Title');
  assert.equal(titleOf('plain first line\nsecond'), 'plain first line');
  assert.deepEqual(sectionsOf('# T\n## A\n### B\n## A\n#### C', 2), ['A', 'B']);
});
