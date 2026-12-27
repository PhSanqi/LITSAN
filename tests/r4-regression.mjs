import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createTestRoot} from './test-isolation.mjs';
import {EntryLru} from '../dist/entry-lru.js';
import {resolveEffectiveStatus} from '../dist/effective-status.js';
import {cardStages, timed} from '../dist/card-timing.js';
import {withFileMutationLock} from '../dist/file-mutation-lock.js';
import {listJobSummaries} from '../dist/distillation-jobs.js';

test('list projects from raw store without any nested payload clone or cross-account disclosure', async t => {
  const root = await createTestRoot('summary-');
  t.after(() => rm(root, {recursive:true,force:true}));
  const iso = new Date().toISOString();
  const job = {job_id:'a', account_id:'acct', target:'l2',scope:'project',project_id:'demo',
    status:'completed',reason:'manual',created_at:iso,updated_at:iso,completed_at:iso,
    result_content:'private',maintenance_merge_content:'private',result_fact_metadata:{},
    result_id:'result', evidence_refs:['l1:original'],evidence_hash:'hash', evidence:[]};
  await mkdir(join(root,'distillation'));
  await writeFile(join(root,'distillation','jobs.json'), JSON.stringify({version:2,jobs:[
    job,{...job,job_id:'b',account_id:'other'},{...job,job_id:'c',result_retirement:'archived'}]}));
  const original = globalThis.structuredClone;
  let jobs;
  try {
    globalThis.structuredClone = () => { throw Error('unexpected full clone'); };
    jobs = await listJobSummaries(root,'acct');
  } finally { globalThis.structuredClone = original; }
  assert.deepEqual(jobs.map(j=>j.job_id),['a']);
  for(const field of ['result_content','maintenance_merge_content','evidence','result_fact_metadata','lease_token']) assert.ok(!(field in jobs[0]));
  jobs[0].evidence_refs.length = 0;
  assert.deepEqual((await listJobSummaries(root,'acct'))[0].evidence_refs,['l1:original']);
});
test('LRU honors reads and late failure cannot evict replacement', () => {
  const c = new EntryLru(2); c.set('a',1).set('b',2); c.get('a'); c.set('c',3);
  assert.deepEqual([...c.keys()],['a','c']);
  c.set('a',4); c.deleteIfSame('a',1); assert.equal(c.get('a'),4);
});
test('effective status on both sides of expiry, no change to completed state', () => {
  const expiry=new Date(1000).toISOString();
  assert.equal(resolveEffectiveStatus('leased',expiry,999),'leased');
  assert.equal(resolveEffectiveStatus('leased',expiry,1000),'pending');
  assert.equal(resolveEffectiveStatus('completed',expiry,1001),'completed');
});
test('overlapping calls keep timing metadata isolated and record lock wait', async t => {
  const root=await createTestRoot('timing-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const results = await Promise.all(['next','submit'].map(async stage=>{
    const stats={};
    await cardStages.run(stats,()=>withFileMutationLock(join(root,'state'),()=>timed(stage,async()=>true)));
    return Object.keys(stats).sort();
  }));
  assert.deepEqual(results,[['lock_wait','next'],['lock_wait','submit']]);
});
