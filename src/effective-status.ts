// Read-side only. Lease ownership and mutation checks remain authoritative.
export function resolveEffectiveStatus<T extends string>(status: T, until: string | undefined, now: number): T | "pending" {
  return status === "leased" && until && Date.parse(until) <= now ? "pending" : status;
}
