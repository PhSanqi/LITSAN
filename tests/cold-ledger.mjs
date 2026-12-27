import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdirSync,readFileSync,writeFileSync,rmSync,renameSync,existsSync} from "node:fs";
import {createTestRoot} from "./test-isolation.mjs";
import {convertLedger,mutateMaintenanceJob,readDistillationJobsSnapshot,listJobSummaries} from "../dist/distillation-jobs.js";
import Database from "better-sqlite3";
import {spawnSync} from "node:child_process";

async function setup(t) {
 const root=await createTestRoot("cold-");
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dir=join(root,"distillation"),path=join(dir,"jobs.json"),db=join(dir,"jobs-cold.sqlite");
 mkdirSync(dir);
 const stamp=new Date().toISOString();
 const base={job_id:"same",target:"l2",account_id:"A",project_id:"demo",scope:"project",created_at:stamp,updated_at:stamp,status:"completed",reason:"manual",evidence_hash:"hash",evidence_refs:["l1:event"],evidence:[{kind:"turn",ref:"l1:event",timestamp:stamp}],result_content:"你好 A",result_fact_metadata:{facts:[1]},maintenance_merge_content:"merged"};
 const original={version:2,jobs:[base,{...base,account_id:"B",result_content:"B"},{...base,job_id:"new",status:"pending",result_content:undefined}]};
 writeFileSync(path,JSON.stringify(original));
 const load=()=>JSON.parse(readFileSync(path,"utf8"));
 return {root,path,load,db,original:load()};
}
test("v3 separates completed data, scopes identical IDs and restores modifications",async t=>{
 const {root,path,db,load,original}=await setup(t);
 const first=await convertLedger(root,3);assert.deepEqual(JSON.parse(readFileSync(first.backup)),original);
 assert.equal(load().version,3);assert.ok(!("evidence" in load().jobs[0]));assert.ok(load().jobs[2].evidence);
 assert.equal((await listJobSummaries(root,"B")).length,1);
 const b=await readDistillationJobsSnapshot(root,"B");assert.equal(b[0].result_content,"B");
 assert.ok(Object.isFrozen(b[0].evidence));
 await mutateMaintenanceJob(root,"A","same",j=>{j.result_content="changed";j.evidence[0].ref="new"});
 await mutateMaintenanceJob(root,"A","new",j=>{j.status="completed";j.result_content="new"});
 const expected=structuredClone(original);expected.jobs[0].result_content="changed";expected.jobs[0].evidence[0].ref="new";
 Object.assign(expected.jobs[2],{status:"completed",result_content:"new"});
 assert.ok(load().jobs[2].cold);assert.equal((await convertLedger(root,3)).from,3);
 await convertLedger(root,2);assert.deepEqual(load(),expected);
 const conn=new Database(db);assert.equal(conn.pragma("quick_check",{simple:true}),"ok");conn.close();
});
test("crash after cold commit leaves the original JSON readable; retry and concurrent writers preserve data",async t=>{
 const {root,path,load,original}=await setup(t);
 const proc=spawnSync(process.execPath,["--input-type=module","-e",`import {packLedger} from './dist/cold-ledger.js'; import {readFileSync} from 'node:fs';const p=process.argv[1];packLedger(p,JSON.parse(readFileSync(p)).jobs,true);process.exit(19)`,path]);
 assert.equal(proc.status,19);assert.deepEqual(load(),original);
 await convertLedger(root,3);
 await Promise.all(Array.from({length:5},()=>mutateMaintenanceJob(root,"A","new",j=>{j.attempts=(j.attempts??0)+1})));
 await convertLedger(root,2);assert.equal(load().jobs[2].attempts,5);
});
test("absent and damaged SQLite fail closed without replacing the hot ledger",async t=>{
 const {root,path,db}=await setup(t);await convertLedger(root,3);const before=readFileSync(path);
 renameSync(db,db+".hold");await assert.rejects(convertLedger(root,2));assert.equal(existsSync(db),false);
 renameSync(db+".hold",db);
 const conn=new Database(db);conn.exec("UPDATE blobs SET payload='{}'");conn.close();
 await assert.rejects(convertLedger(root,2),/damaged/);assert.ok(readFileSync(path).equals(before));
});
test("no implicit upgrade of normal stores; malformed input is preserved",async t=>{
 const {root,path,load}=await setup(t);
 await mutateMaintenanceJob(root,"A","new",j=>{j.attempts=1});assert.equal(load().version,2);
 const text='{"version":2,"jobs":[],"unrecognized":1}';writeFileSync(path,text);
 await assert.rejects(convertLedger(root,3));assert.equal(readFileSync(path,"utf8"),text);
});

test("new optional fields survive repacking without prior hydration",async t=>{
 const {root,path,load,original}=await setup(t);
 const {packLedger,unpackLedger}=await import("../dist/cold-ledger.js");
 delete original.jobs[0].result_content;
 writeFileSync(path,JSON.stringify(original));
 await convertLedger(root,3);
 const jobs=unpackLedger(path,load(),false).jobs;
 jobs[0].result_content="added";
 original.jobs[0].result_content="added";
 assert.deepEqual(unpackLedger(path,JSON.parse(JSON.stringify(packLedger(path,jobs))),true),original);
});
test("batch snapshots keep cold fields lazy and isolate subsequent edits",async t=>{
 const {root,load}=await setup(t);
 const {withDistillationJobsBatch}=await import("../dist/distillation-jobs.js");
 const {hasLazyPayload}=await import("../dist/cold-ledger.js");
 await convertLedger(root,3);
 await withDistillationJobsBatch(root,async()=>{
   await mutateMaintenanceJob(root,"A","new",j=>{j.status="completed";j.result_content="pending flush"});
   const jobs=await readDistillationJobsSnapshot(root,"A");
   const old=jobs.find(j=>j.job_id==="same");
   assert.ok(hasLazyPayload(old));
   assert.equal(jobs.find(j=>j.job_id==="new").result_content,"pending flush");
   await mutateMaintenanceJob(root,"A","same",j=>{j.result_content="edited"});
   assert.equal(old.result_content,"你好 A");
   assert.ok(Object.isFrozen(old.evidence[0]));
   assert.equal((await readDistillationJobsSnapshot(root,"A")).find(j=>j.job_id==="same").result_content,"edited");
 });
 await convertLedger(root,2);
 assert.equal(load().jobs[0].result_content,"edited");
});
test("lazy scanning checks corruption and releases the reader after a failed scan",async t=>{
 const {root,db}=await setup(t);
 await convertLedger(root,3);
 const rows=await readDistillationJobsSnapshot(root);
 const conn=new Database(db);
 conn.exec("UPDATE blobs SET payload='{}' WHERE account='B'");conn.close();
 assert.equal(rows.find(j=>j.account_id==="A"&&j.status==="completed").result_content,"你好 A");
 assert.throws(()=>rows.find(j=>j.account_id==="B").evidence,/damaged/);
 await Promise.resolve();
 renameSync(db,db+".hold");
 renameSync(db+".hold",db);
});
for(const version of [2,3]) test("single-row lookup isolates accounts, retired jobs and caller mutation v"+version,async t=>{
 const {root,path,load}=await setup(t);
 const {findDistillationJob,withDistillationJobsBatch}=await import("../dist/distillation-jobs.js");
 const data=load();
 data.jobs.push({...data.jobs[0],job_id:"retired",result_retirement:{reason:"obsolete"}});
 writeFileSync(path,JSON.stringify(data));
 await convertLedger(root,version);
 assert.equal(await findDistillationJob(root,"A","retired"),undefined);
 assert.equal(await findDistillationJob(root,"other","same"),undefined);
 await assert.rejects(findDistillationJob(root,"","same"),/account/);
 const a=await findDistillationJob(root,"A","same");
 a.evidence[0].ref="caller-change";
 assert.equal((await findDistillationJob(root,"A","same")).evidence[0].ref,"l1:event");
 assert.equal((await findDistillationJob(root,"B","same")).result_content,"B");
 await withDistillationJobsBatch(root,async()=>{
   await mutateMaintenanceJob(root,"A","new",j=>{j.attempts=3});
   assert.equal((await findDistillationJob(root,"A","new")).attempts,3);
 });
});
test("single-row lookup never hydrates unrelated archived bodies",async t=>{
 const {root,db}=await setup(t);
 const {findDistillationJob}=await import("../dist/distillation-jobs.js");
 await convertLedger(root,3);
 const c=new Database(db);
 c.exec("UPDATE blobs SET payload='{}' WHERE account='A'");c.close();
 assert.equal((await findDistillationJob(root,"A","new")).status,"pending");
 await assert.rejects(findDistillationJob(root,"A","same"),/damaged/);
});
