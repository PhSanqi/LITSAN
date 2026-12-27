import { resolve } from "node:path";
import {convertLedger} from "../dist/distillation-jobs.js";
const [mode,root,...extra]=process.argv.slice(2);
if(!root || extra.length || !["check","archive","restore"].includes(mode))
  throw Error("Usage: node scripts/cold-ledger.mjs check|archive|restore STATE_ROOT (stop writers before changes)");
console.log(JSON.stringify(await convertLedger(resolve(root),mode==="restore"?2:3,mode==="check")));
