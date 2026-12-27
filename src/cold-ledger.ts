import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DistillationJob } from "./contracts/distillation.js";

const fields = ["evidence", "result_content", "result_fact_metadata", "maintenance_merge_content"] as const;
type Hot = Partial<DistillationJob> & { cold?: { hash: string; keys: string[] } };
type Wire = { version: 3; jobs: Hot[] };
const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const file = (path: string) => join(dirname(path), "jobs-cold.sqlite");
const sql = "SELECT payload FROM blobs WHERE account=? AND job=? AND hash=?";
const lazy = new WeakMap<DistillationJob, {ref: NonNullable<Hot["cold"]>; account: string; id: string}>();
const COLD_FROZEN_CACHE_MAX = 64;
const frozenBlobCache = new Map<string, Record<string, unknown>>();

function getFrozenBlob(key: string): Record<string, unknown> | undefined {
  const hit = frozenBlobCache.get(key);
  if (!hit) return undefined;
  frozenBlobCache.delete(key);
  frozenBlobCache.set(key, hit);
  return hit;
}

function setFrozenBlob(key: string, value: Record<string, unknown>): void {
  frozenBlobCache.delete(key);
  frozenBlobCache.set(key, value);
  while (frozenBlobCache.size > COLD_FROZEN_CACHE_MAX) {
    const oldest = frozenBlobCache.keys().next().value;
    if (oldest === undefined) break;
    frozenBlobCache.delete(oldest);
  }
}

function verify(text: string | Buffer, ref: NonNullable<Hot["cold"]>) {
  if ((typeof text !== "string" && !Buffer.isBuffer(text)) || digest(text) !== ref.hash) throw Error("missing or damaged cold job payload");
  const data = JSON.parse(typeof text === "string" ? text : text.toString("utf8"));
  if (JSON.stringify(Object.keys(data)) !== JSON.stringify(ref.keys) || !Array.isArray(data.evidence))
    throw Error("invalid cold job fields");
  return data;
}

// Preserve references only while all archived properties are untouched.
function referencedRow(job: DistillationJob): Hot | undefined {
  const previous = lazy.get(job);
  const ref = previous?.ref;
  if (previous && ref && previous.account === job.account_id && previous.id === job.job_id &&
      fields.every(key => ref.keys.includes(key) || !(key in job)) &&
      ref.keys.every(k => Object.getOwnPropertyDescriptor(job,k)?.get)) {
    const hot: Hot = Object.create(null);
    for (const k of Object.keys(job)) if (!ref.keys.includes(k)) Reflect.set(hot,k,Reflect.get(job,k));
    hot.cold = ref;
    return hot;
  }
}

// Preserve uncommitted changes without forcing every archived getter.
export function cloneBatchJobs(path: string, jobs: DistillationJob[]): DistillationJob[] {
  const rows = jobs.map(job => referencedRow(job) ?? job);
  const copy = structuredClone(rows);
  return unpackRows(path, {version:3, jobs:copy}, false, true).jobs as DistillationJob[];
}

// A synchronous traversal shares one prepared statement. No idle connection
// survives the microtask boundary, including after a failed integrity check.
function payloadReader(path: string) {
  let read: ((ids: unknown[]) => Buffer) | undefined;
  return (ids: unknown[]) => {
    if (!read) {
      const db = new Database(file(path), {readonly:true, fileMustExist:true});
      queueMicrotask(() => { read = undefined; db.close(); });
      const query = db.prepare("SELECT CAST(payload AS BLOB) FROM blobs WHERE account=? AND job=? AND hash=?").pluck();
      read = keys => query.get(...keys) as Buffer;
    }
    return read(ids);
  };
}

// Every payload is immutable. Commit SQLite first; the subsequent JSON rename is
// the publication point. A crash before the rename leaves only unreferenced rows.
export function packLedger(path: string, jobs: DistillationJob[], create = false): Wire {
  if (create) closeSync(openSync(file(path), "a", 0o600));
  const db = new Database(file(path), { fileMustExist: true });
  try {
    db.pragma("synchronous = FULL");
    if (create) db.exec("CREATE TABLE IF NOT EXISTS blobs(account TEXT, job TEXT, hash TEXT, payload TEXT NOT NULL, PRIMARY KEY(account,job,hash)) WITHOUT ROWID");
    const insert = db.prepare("INSERT INTO blobs(account,job,hash,payload) VALUES(?,?,?,?) ON CONFLICT DO NOTHING");
    const get = db.prepare(sql).pluck();
    return db.transaction((): Wire => ({version: 3, jobs: jobs.map(job => {
      if ("cold" in job) throw Error("reserved job field");
      if (job.status !== "completed") return job;
      const existing = referencedRow(job);
      if (existing) return existing;
      const hot: Hot = {...job};
      const data: Record<string,unknown> = {};
      for (const key of fields) { data[key] = job[key]; delete hot[key]; }
      const text = JSON.stringify(data), hash = digest(text);
      const ids = [job.account_id, job.job_id, hash];
      if (!insert.run(...ids,text).changes && get.get(...ids) !== text) throw Error("cold job integrity conflict");
      hot.cold = {hash, keys: fields.filter(k => data[k] !== undefined)};
      return hot;
    }) }))();
  } finally { db.close(); }
}

export function unpackLedger(path: string, wire: Wire, eager: boolean) {
  return unpackRows(path, wire, eager, false);
}

function unpackRows(path: string, wire: Wire, eager: boolean, batch: boolean) {
  const read = payloadReader(path);
  if (!Array.isArray(wire.jobs)) throw Error("invalid hot ledger");
  const db = new Database(file(path), {readonly:true, fileMustExist:true});
  try {
    const get = db.prepare(sql).pluck();
    const exists = db.prepare("SELECT 1 FROM blobs WHERE account=? AND job=? AND hash=?");
    for (const row of wire.jobs) {
      const ref = row.cold;
      if (!ref) {
        if (!batch && row.status === "completed") throw Error("missing completed job reference");
        continue;
      }
      if (row.status !== "completed" || !Array.isArray(ref.keys) || !ref.keys.includes("evidence") ||
          ref.keys.some(k => !(fields as readonly string[]).includes(k)) || fields.some(k => k in row) ||
          !/^[a-f0-9]{64}$/.test(ref.hash)) throw Error("invalid cold job reference");
      const ids = [row.account_id,row.job_id,ref.hash];
      delete row.cold;
      if (eager) { Object.assign(row,verify(get.get(...ids) as string,ref)); continue; }
      if (!exists.get(...ids)) throw Error("missing cold job payload");
      const job = row as DistillationJob;
      lazy.set(job,{ref, account:job.account_id, id:job.job_id});
      const cacheKey = `${file(path)}\0${row.account_id}\0${row.job_id}\0${ref.hash}`;
      function hydrate() {
        if (Object.isFrozen(job)) {
          const cached = getFrozenBlob(cacheKey);
          if (cached) return cached;
          const data = verify(read(ids), ref!);
          freezeJobTree(data);
          setFrozenBlob(cacheKey, data);
          return data;
        }
        const data = verify(read(ids), ref!);
        for (const k of ref!.keys) {
          if (Object.getOwnPropertyDescriptor(job,k)?.get)
            Object.defineProperty(job,k,{value:data[k],writable:true,configurable:true,enumerable:true});
        }
        lazy.delete(job);
        return data;
      }
      for (const k of ref.keys) Object.defineProperty(job,k,{
        enumerable:true, configurable:true,
        get(){ return hydrate()[k]; },
        set(value){ if(Object.isFrozen(job)) throw TypeError("immutable job"); hydrate(); Reflect.set(job,k,value); }
      });
    }
    return {version:2, jobs:wire.jobs};
  } finally { db.close(); }
}

export function hasLazyPayload(value: object) { return lazy.has(value as DistillationJob); }
/** Check whether a job carries a non-empty cold field without forcing SQLite hydration when lazy. */
export function hasColdField(job: DistillationJob, field: typeof fields[number]): boolean {
  const entry = lazy.get(job);
  if (entry) return entry.ref.keys.includes(field);
  const value = job[field];
  return typeof value === "string" ? Boolean(value.trim()) : value !== undefined && value !== null;
}
export type ColdLedger = Wire;


// Do not materialize archived fields just to freeze a read-only snapshot.
export function freezeJobTree(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (hasLazyPayload(value)) {
    for (const key of Object.keys(value)) {
      const property = Object.getOwnPropertyDescriptor(value,key);
      if (property && !property.get) freezeJobTree(property.value);
    }
  } else Object.values(value).forEach(freezeJobTree);
  Object.freeze(value);
}
