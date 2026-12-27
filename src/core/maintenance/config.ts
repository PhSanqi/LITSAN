import type { MaintenanceConfig } from "../../contracts/maintenance.js";
const integer = (raw: unknown, fallback: number, min: number, max: number) =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.max(min, Math.min(max, Math.trunc(raw))) : fallback;
export function normalizeMaintenanceConfig(value: unknown = {}): MaintenanceConfig {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    conversation_maintenance: raw.conversation_maintenance === "quiet" || raw.conversation_maintenance === "visible" ? raw.conversation_maintenance : "off",
    offer_style: raw.offer_style === "optional" ? "optional" : "delegate_request",
    daily_card_cap: integer(raw.daily_card_cap, 20, 1, 500), daily_est_token_cap: integer(raw.daily_est_token_cap, 60000, 1000, 2000000),
    inline_every_n_turns: integer(raw.inline_every_n_turns, 5, 1, 50), delegate_min_interval_s: integer(raw.delegate_min_interval_s, 60, 0, 3600),
    heavy_turn_chars: integer(raw.heavy_turn_chars, 12000, 1000, 200000), cross_project: raw.cross_project === true,
    inline_fallback_max_skips: integer(raw.inline_fallback_max_skips, 3, 1, 8),
    client_no_submit_min_unsubmitted: integer(raw.client_no_submit_min_unsubmitted, 3, 1, 100),
    client_no_submit_window_days: integer(raw.client_no_submit_window_days, 7, 1, 60),
    client_probe_interval_h: integer(raw.client_probe_interval_h, 24, 1, 720),
    opted_out_projects: Array.isArray(raw.opted_out_projects) ? [...new Set(raw.opted_out_projects.filter((p): p is string => typeof p === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(p)))].slice(0, 200) : []
  };
}
