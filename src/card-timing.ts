import { AsyncLocalStorage } from "node:async_hooks";

// Nested stages can overlap. Only aggregate durations, never payloads or lock paths.
export const cardStages = new AsyncLocalStorage<Record<string, number>>();
export function recordStage(name: string, started: number) {
  const stages = cardStages.getStore();
  if (stages) stages[name] = Math.round(((stages[name] ?? 0) + performance.now() - started) * 1000) / 1000;
}
export async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await work(); }
  finally { recordStage(name, start); }
}
