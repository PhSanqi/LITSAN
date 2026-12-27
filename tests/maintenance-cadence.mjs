import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceDemand, cadenceAllowance, cadenceSummary, compareL2Completion } from '../dist/core/maintenance/cadence.js';
import { inlineDispatchBudget } from '../dist/core/maintenance/dispatch.js';
import { renderConsole } from '../dist/web-ui.js';
const now = Date.parse('2026-11-06T12:00:00Z'), iso = n => new Date(n).toISOString();
const job = (id, refs, status = 'pending') => ({ job_id: id, target: 'l2', project_id: 'a', status,
  created_at: iso(now - 7200000), evidence: refs.map(ref => ({ ref, kind: 'turn', user_text: 'x'.repeat(800) })), evidence_refs: refs,
  ...(status === 'completed' ? { result_kind: 'l2', completed_at: iso(now - 600000) } : {}) });
const opp = (id, ago = 3600000, issued = 2) => ({ event_id: id, project: 'a', branch_id: 'main', started_at: iso(now - ago),
  source_window_since: iso(now - 86400000), at: iso(now - ago), parent_jobs: 2, issued, reason: issued ? 'turn_cap' : 'no_eligible_card' });

test('source accounting deduplicates requeues, excludes noncanonical completion and repeated base evidence', () => {
  const jobs = [job('old', ['l1:a'], 'completed'), job('new', ['l1:a', 'l1:b']), job('duplicate', ['l1:b']),
    { ...job('branch', ['l1:c'], 'completed'), result_kind: 'branch_draft' }];
  const d = sourceDemand(jobs, now - 86400000);
  assert.equal(d.pending_sources, 1); assert.equal(d.pending_source_tokens, 200);
  assert.equal(d.incoming_sources, 3); assert.equal(d.committed_sources, 1);
  assert.equal(sourceDemand(jobs, now - 300000).committed_sources, 0);
});

test('new content and old debt raise bounded allowance; busy cannot veto the first eligible card', () => {
  const small = cadenceAllowance(100, 100), debt = cadenceAllowance(100, 80000), large = cadenceAllowance(20000, 90000);
  assert.ok(debt.totalTokens > small.totalTokens); assert.ok(large.totalTokens > debt.totalTokens);
  assert.equal(large.totalTokens, 32000); assert.equal(large.limit, 8);
  const base = { pending: 1, oldestHours: 0, usedCards: 0, usedTokens: 0, dailyCardsLeft: 0, dailyTokensLeft: 0,
    elapsedMs: 0, stopped: false, allowance: large, profile: { availability: 'busy', available_tokens: 0 } };
  assert.equal(inlineDispatchBudget(base).reason, 'ready');
  assert.equal(inlineDispatchBudget({ ...base, usedCards: 1 }).reason, 'daily_cap');
  assert.equal(inlineDispatchBudget({ ...base, pending: 0 }).totalTokens, 32000);
});

test('silence is waiting; three mature opportunities without canonical commit are a stalled chain', () => {
  const jobs = [job('pending', ['l1:a'])];
  assert.equal(cadenceSummary([], jobs, [], now).state, 'waiting_for_conversation');
  assert.equal(cadenceSummary([opp('1', 1000)], jobs, [], now).state, 'in_progress');
  const opportunities = [opp('1', 7200000), opp('2', 5400000), opp('3')];
  assert.equal(cadenceSummary(opportunities, jobs, [], now).state, 'no_commit_after_opportunities');
  assert.equal(cadenceSummary(opportunities.map(o => ({ ...o, issued: 0 })), jobs, [], now).state, 'dispatch_blocked');
  const done = job('done', ['l1:b'], 'completed');
  const s = cadenceSummary(opportunities, [...jobs, done], [], now);
  assert.equal(s.state, 'progress_observed'); assert.equal(s.committed_l2_revisions, 1);
  assert.equal(cadenceSummary(opportunities, [done], [], now).state, 'clear');
  assert.equal(cadenceSummary(opportunities.map(o => ({ ...o, reason: 'setting_off' })), jobs, [], now).opportunities_24h, 0);
});

test('review and nearly finished groups win, while aged groups cannot be starved by new short groups', () => {
  const card = (id, stage = 'extract') => ({ card_id: id, kind: 'l2_chunk', input: { stage }, status: 'pending', created_at: iso(now - 1000) });
  const a = card('a'), b = card('b'), c = card('c'), review = card('review','review');
  const sets = [{ status: 'open', card_ids: ['a','c'], created_at: iso(now - 2000) }, { status: 'open', card_ids: ['b'], created_at: iso(now - 1000) }];
  assert.ok(compareL2Completion(review, a, [a,b,c,review], sets, now) < 0);
  assert.ok(compareL2Completion(b, a, [a,b,c], sets, now) < 0);
  sets[0].created_at = iso(now - 72 * 3600000);
  assert.ok(compareL2Completion(a, b, [a,b,c], sets, now) < 0);
});

test('Console distinguishes no opportunities from stalled work in both languages and escapes values', () => {
  const html = renderConsole({ account: { account_id: 'a', username: 'admin', role: 'admin' }, accounts: [], projects: [], adminView: true, localControl: true, selectedAccountId: 'a' });
  const fn = html.slice(html.indexOf('function conversationCadenceHtml(){'), html.indexOf('function maintenancePolicyHtml(){'));
  const render = new Function('payload', 'lang', 'esc', 'fmtTime', fn + ';return conversationCadenceHtml();');
  const esc = x => String(x).replaceAll('<','&lt;').replaceAll('>','&gt;');
  const summary = cadenceSummary([], [job('j',['l1:a'])], [], now);
  const payload = { maintenance: { today: { conversation_cadence: summary } } };
  assert.match(render(payload,'zh',esc,String), /等待正常对话/);
  assert.match(render(payload,'en',esc,String), /Waiting for a normal conversation/);
  summary.state = 'no_commit_after_opportunities'; summary.stop_reasons = { '<script>': 2 };
  const output = render(payload,'zh',esc,String);
  assert.match(output, /连续处理机会后仍无入库/); assert.ok(!output.includes('<script>'));
  assert.ok(html.includes('automaticDispatchHtml()+conversationCadenceHtml()'));
});
