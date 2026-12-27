import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync} from "node:fs";
import {createTestRoot} from "./test-isolation.mjs";
import {convertLedger} from "../dist/distillation-jobs.js";

const inject = `
import fs from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import assert from "node:assert/strict";
const [root,point,target]=process.argv.slice(1);
const method=point==="rename"?"rename":"writeFile";
const original=fs[method];
fs[method]=async (path,...args)=>{
 if(String(path).includes(point==="backup"?"jobs.json.before-":"jobs.json.tmp-")){
   if(method==="writeFile") await original(path,"partial",{mode:0o600});
   throw Object.assign(Error("injected "+point),{code:point==="rename"?"EPERM":"ENOSPC"});
 }
 return original(path,...args);
};
syncBuiltinESMExports();
const {convertLedger}=await import("./dist/distillation-jobs.js");
await assert.rejects(convertLedger(root,Number(target)),{code:point==="rename"?"EPERM":"ENOSPC",message:"injected "+point});
`;

for (const point of ["backup","temporary","rename"]) test("conversion survives simulated "+point+" failure in both directions",async t=>{
 const root=await createTestRoot("conversion-fault-");
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dir=join(root,"distillation"),file=join(dir,"jobs.json");
 mkdirSync(dir);
 const stamp=new Date().toISOString();
 const job={job_id:"id",account_id:"acct",project_id:"sample",target:"l2",scope:"project",status:"completed",created_at:stamp,updated_at:stamp,reason:"manual",evidence_hash:"hash",evidence_refs:[],evidence:[],result_content:"保留这条记录"};
 const initial={version:2,jobs:[job]};
 writeFileSync(file,JSON.stringify(initial));
 for(const version of [3,2]){
   const before=readFileSync(file);
   const proc=spawnSync(process.execPath,["--input-type=module","-e",inject,root,point,String(version)],{encoding:"utf8"});
   assert.equal(proc.status,0,proc.stderr);
   assert.deepEqual(readFileSync(file),before);
   assert.ok(!readdirSync(dir).some(n=>n.includes(".tmp-")));
   for(const name of readdirSync(dir).filter(n=>n.startsWith("jobs.json.before-")))
     assert.doesNotThrow(()=>JSON.parse(readFileSync(join(dir,name))));
   await convertLedger(root,version);
   if(version===3){
     const copy=join(root,"restored");
     mkdirSync(join(copy,"distillation"),{recursive:true});
     for(const name of ["jobs.json","jobs-cold.sqlite"]) copyFileSync(join(dir,name),join(copy,"distillation",name));
     await convertLedger(copy,2);
     assert.deepEqual(JSON.parse(readFileSync(join(copy,"distillation","jobs.json"))),initial);
   }
 }
 assert.deepEqual(JSON.parse(readFileSync(file)),initial);
});
