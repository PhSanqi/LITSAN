import { cardStages } from "../../card-timing.js";
import { toolName } from "../../brand.mjs";
import { jsonResult, type ToolDefinition } from "./shared.js";
import type { MaintenanceDeps } from "../../maintenance-control.js";
import type { MaintenanceCardKind } from "../../contracts/maintenance.js";
import { nextCard, queueStatus, submitCard, releaseCard, loadInlineCard, claimInlineMaintenance } from "../../maintenance-control.js";
import type { MaintenanceCardLane, MaintenanceCardOrder } from "../../core/maintenance/cadence.js";
import { requiredString, optionalString, optionalInteger, type CatalogContext, CLIENT_PROFILE_SCHEMA } from "./shared.js";
import { listCaptureEvents } from "../../capture.js";
import { resolveCaptureProject } from "../../capture-project-resolution.js";
import { eventBranchAssignment } from "../../capture-branch-assignments.js";
import { inlineTurnOwner } from "../../maintenance-control.js";
import { appendMaintenanceCallTiming, readMaintenanceLog, readMaintenanceStore, type MaintenanceCallTiming } from "../../maintenance-store.js";
import { inlineMaintenanceTurnEligible } from "../../core/maintenance/dispatch.js";

export function cardTools(deps: { runtime: MaintenanceDeps["runtime"]; context: CatalogContext }): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const { runtime, context: { stateRoot } } = deps;
  // A continuation pushed after a submit carries the breaker key of the lease just submitted: pushed chains stay counted,
  // explicit chains (litsan_card next) stay uncounted, so explicit accepts never lift the pushed-card breaker.
  const pushedLeaseClient = async (eventId: string, cardId: string) => (await readMaintenanceLog(stateRoot, runtime.accountId))
    .filter(e => e.harness === inlineTurnOwner(eventId) && e.card_id === cardId && e.outcome === "leased").at(-1)?.client;
  // Batch responses list fields that are identical across cards once, under shared.
  const hoist = (cards: Record<string, unknown>[]) => {
    const shared: Record<string, unknown> = {};
    for (const field of ["instructions", "answer_schema"] as const) {
      const values = cards.map(c => c[field]).filter(v => v !== undefined);
      if (values.length === cards.length && values.length > 1 && values.every(v => JSON.stringify(v) === JSON.stringify(values[0]))) shared[field] = values[0];
    }
    const recent = cards.map(c => (c.input as { base_recent?: unknown } | undefined)?.base_recent);
    if (cards.length > 1 && recent.every(r => r !== undefined && JSON.stringify(r) === JSON.stringify(recent[0]))) shared.base_recent = recent[0];
    const slim = cards.map(c => {
      const copy: Record<string, unknown> = { ...c };
      for (const field of ["instructions", "answer_schema"]) if (field in shared) delete copy[field];
      if ("base_recent" in shared && copy.input && typeof copy.input === "object") { const { base_recent: _r, ...rest } = copy.input as Record<string, unknown>; copy.input = rest; }
      return copy;
    });
    return { ...(Object.keys(shared).length ? { shared } : {}), cards: slim };
  };
  const batchCount = (value: unknown) => {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) throw new TypeError("count must be an integer from 1 to 5");
    return value as number;
  };
  const submissionList = (value: unknown) => {
    if (!Array.isArray(value) || value.length < 1 || value.length > 5) throw new TypeError("submissions must list 1-5 {card_id, lease_token, answer}");
    return value.map((item, index) => {
      if (!item || typeof item !== "object" || typeof (item as Record<string, unknown>).card_id !== "string" || typeof (item as Record<string, unknown>).lease_token !== "string" ||
        !Object.hasOwn(item, "answer")) throw new TypeError(`submissions[${index}] needs card_id, lease_token and answer`);
      const entry = item as { card_id: string; lease_token: string; answer: unknown };
      return { cardId: entry.card_id, leaseToken: entry.lease_token, answer: entry.answer };
    });
  };
  const runCard = async (args: Record<string, unknown>) => {
      const base = { stateRoot, runtime, harness: runtime.source.platform ?? "mcp-harness", profile: args.client_profile };
      const requestedAction = requiredString(args.action, "action");
      // Cached clients already expose next and inline_turn_event; never let malformed inline claims fall through to worker scope.
      const action = requestedAction === "next" && Object.hasOwn(args, "inline_turn_event") ? "inline_claim" : requestedAction;
      const count = batchCount(args.count);
      if (count !== undefined && action !== "inline_claim") throw new TypeError("count is supported only with next and inline_turn_event");
      const submissions = args.submissions === undefined ? undefined : submissionList(args.submissions);
      if (submissions && action !== "submit") throw new TypeError("submissions is supported only with submit");
      if (submissions && (args.card_id !== undefined || args.lease_token !== undefined || args.answer !== undefined))
        throw new TypeError("use submissions[] or card_id/lease_token/answer, not both");
      // A turn may give back its own in-turn lease (e.g. a batch card it decided to skip) instead of leaving it locked
      // until the 15-minute lease expires. The lease token and the turn's owner must both match; nothing else is released.
      if (action === "release" && Object.hasOwn(args, "inline_turn_event")) {
        const inlineEvent = optionalString(args.inline_turn_event);
        if (!inlineEvent || !(await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0])
          return jsonResult({ ok: false, code: "turn_unavailable" });
        return jsonResult(await releaseCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: requiredString(args.card_id, "card_id"),
          leaseToken: requiredString(args.lease_token, "lease_token") }));
      }
      // Submit must report a project mismatch through the card rejection path.
      if (action === "submit" || action === "inline_load" || action === "inline_claim") {
        const canonical = async (value: unknown) => { const ref = optionalString(value); return ref ? await runtime.projects.resolve(runtime.accountId, ref) ?? ref : undefined; };
        const inlineEvent = optionalString(args.inline_turn_event);
        if (inlineEvent) {
          const event = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
          if (!event || !["open", "partial", "complete"].includes(event.capture_status ?? ""))
            return jsonResult({ ok: false, code: "turn_unavailable" });
          const resolved = await resolveCaptureProject(event, ref => runtime.projects.resolve(runtime.accountId, ref), stateRoot);
          const project = resolved.projectId, requested = await canonical(args.project), workspace = await canonical(args.workspace_project);
          if (!project || [requested, workspace].some(ref => ref !== undefined && ref !== project))
            return jsonResult({ ok: false, code: "wrong_project" });
          const branch = await eventBranchAssignment(stateRoot, runtime.accountId, inlineEvent);
          if (action === "inline_claim" && count !== undefined) {
            if (!inlineMaintenanceTurnEligible(event)) return jsonResult({ ok: false, code: "turn_unavailable" });
            const batch = await claimInlineMaintenance({ stateRoot, runtime, projectId: project, eventId: inlineEvent,
              branchId: branch?.branch_id ?? "main", profile: args.client_profile, hydrate: true, count, compactResume: true,
              allowVisible: event.provenance?.inline_maintenance_visible === true }) as { ok: boolean; cards?: Record<string, unknown>[]; dispatch?: unknown; code?: string };
            const latest = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
            if (batch.cards?.length && (!latest || !inlineMaintenanceTurnEligible(latest))) {
              for (const card of batch.cards) await releaseCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: card.card_id as string, leaseToken: card.lease_token as string });
              return jsonResult({ ok: false, code: "turn_unavailable" });
            }
            return jsonResult({ ok: batch.ok, ...hoist(batch.cards ?? []), ...(batch.dispatch ? { dispatch: batch.dispatch } : {}), ...(batch.code ? { code: batch.code } : {}) });
          }
          if (action === "submit" && submissions) {
            const results: Record<string, unknown>[] = [];
            for (const item of submissions) {
              try {
                results.push({ card_id: item.cardId, ...await submitCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: item.cardId, leaseToken: item.leaseToken,
                  answer: item.answer, project, inlineTurnId: inlineEvent, inlineBranchId: branch?.branch_id ?? "main" }) });
              } catch (error) {
                console.error("[litsan] batch submit:", error);
                results.push({ card_id: item.cardId, ok: false, code: "processing_error" });
              }
            }
            // One bad card never fails the others; after progress the next batch of the same size follows.
            let next: Record<string, unknown> | undefined;
            const latest = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
            // A card waiting for its one corrected resubmit keeps its lease: no continuation until it is resolved.
            if (results.some(r => r.ok === true && !r.already_accepted && !r.merge_error) && !results.some(r => r.lease_retained === true) &&
              latest && inlineMaintenanceTurnEligible(latest)) {
              try {
                const batch = await claimInlineMaintenance({ stateRoot, runtime, projectId: project, eventId: inlineEvent, branchId: branch?.branch_id ?? "main",
                  profile: args.client_profile, hydrate: true, count: submissions.length, compactResume: true,
                  allowVisible: latest.provenance?.inline_maintenance_visible === true }) as { cards?: Record<string, unknown>[]; dispatch?: unknown };
                next = { ...hoist(batch.cards ?? []), ...(batch.dispatch ? { dispatch: batch.dispatch } : {}) };
              } catch (error) { console.error("[litsan] batch continuation:", error); }
            }
            return jsonResult({ ok: results.every(r => r.ok === true), results, ...(next ? { next } : {}) });
          }
          if (action === "inline_claim") {
            if (!inlineMaintenanceTurnEligible(event)) return jsonResult({ ok: false, code: "turn_unavailable" });
            const selected = await claimInlineMaintenance({ stateRoot, runtime, projectId: project, eventId: inlineEvent,
              // An explicit claim is never gated by the pushed-card breaker and its accepts do not lift it.
              branchId: branch?.branch_id ?? "main", profile: args.client_profile, hydrate: true, compactResume: true,
              allowVisible: event.provenance?.inline_maintenance_visible === true });
            if (selected.card) {
              const latest = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
              if (!latest || !inlineMaintenanceTurnEligible(latest)) {
                await releaseCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: selected.card.card_id, leaseToken: selected.card.lease_token });
                return jsonResult({ ok: false, code: "turn_unavailable" });
              }
            }
            return jsonResult(selected);
          }
          if (action === "inline_load") return jsonResult(await loadInlineCard({ stateRoot, runtime, projectId: project, inlineTurnId: inlineEvent,
            inlineBranchId: branch?.branch_id ?? "main", cardId: requiredString(args.card_id, "card_id"), leaseToken: requiredString(args.lease_token, "lease_token") }));
          const accepted = await submitCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: requiredString(args.card_id, "card_id"),
            leaseToken: requiredString(args.lease_token, "lease_token"), answer: args.answer, project,
            inlineTurnId: inlineEvent, inlineBranchId: branch?.branch_id ?? "main" });
          // Successful submissions advance the queue without asking the AI to report availability.
          if (accepted.ok && !("already_accepted" in accepted) && !("merge_error" in accepted && accepted.merge_error)) {
            const latest = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
            // Cards from a batch that are still held come first; never let a continuation release them.
            const stillHeld = (await readMaintenanceStore(stateRoot, runtime.accountId)).cards.some(c => c.status === "leased" && c.lease?.owner === inlineTurnOwner(inlineEvent));
            if (latest && inlineMaintenanceTurnEligible(latest) && !stillHeld) {
              try {
                const next = await claimInlineMaintenance({ stateRoot, runtime, projectId: project, eventId: inlineEvent,
                  branchId: branch?.branch_id ?? "main", profile: args.client_profile, hydrate: true, client: await pushedLeaseClient(inlineEvent, requiredString(args.card_id, "card_id")),
                  allowVisible: latest.provenance?.inline_maintenance_visible === true });
                if (next.card) {
                  const current = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: inlineEvent, limit: 1 }))[0];
                  if (!current || !inlineMaintenanceTurnEligible(current)) {
                    await releaseCard({ ...base, harness: inlineTurnOwner(inlineEvent), cardId: next.card.card_id, leaseToken: next.card.lease_token });
                    return jsonResult(accepted);
                  }
                }
                return jsonResult({ ...accepted, dispatch: next.dispatch, ...(next.card ? { inline_maintenance: next.card } : {}) });
              } catch (error) {
                console.error("[litsan] automatic card continuation:", error);
                return jsonResult({ ...accepted, dispatch_error: "allocation_unavailable" });
              }
            }
          }
          return jsonResult(accepted);
        }
        if (action === "inline_load" || action === "inline_claim") return jsonResult({ ok: false, code: "turn_unavailable" });
        if (submissions) {
          const project = await canonical(args.project), workspaceProject = await canonical(args.workspace_project);
          const results: Record<string, unknown>[] = [];
          for (const item of submissions) {
            try { results.push({ card_id: item.cardId, ...await submitCard({ ...base, cardId: item.cardId, leaseToken: item.leaseToken, answer: item.answer, project, workspaceProject }) }); }
            catch (error) { console.error("[litsan] batch submit:", error); results.push({ card_id: item.cardId, ok: false, code: "processing_error" }); }
          }
          return jsonResult({ ok: results.every(r => r.ok === true), results });
        }
        return jsonResult(await submitCard({ ...base, cardId: requiredString(args.card_id, "card_id"), leaseToken: requiredString(args.lease_token, "lease_token"),
          answer: args.answer, project: await canonical(args.project), workspaceProject: await canonical(args.workspace_project) }));
      }
      const refs = [optionalString(args.project), optionalString(args.workspace_project)].filter((p): p is string => Boolean(p));
      const projects = await Promise.all(refs.map(ref => runtime.projects.resolve(runtime.accountId, ref)));
      if (projects.some(p => !p) || new Set(projects).size > 1) throw new Error("wrong_project");
      const projectId = projects[0] ?? undefined;
      const laneRaw = optionalString(args.lane);
      const lane = laneRaw === "hot" || laneRaw === "debt" || laneRaw === "all" ? laneRaw as MaintenanceCardLane : undefined;
      if (laneRaw !== undefined && !lane) throw new TypeError("lane must be all, hot, or debt");
      const orderRaw = optionalString(args.order);
      const order = orderRaw === "default" || orderRaw === "hot_first" || orderRaw === "oldest" ? orderRaw as MaintenanceCardOrder : undefined;
      if (orderRaw !== undefined && !order) throw new TypeError("order must be default, hot_first, or oldest");
      const hotWindowDays = optionalInteger(args.hot_window_days);
      if (hotWindowDays !== undefined && (hotWindowDays < 1 || hotWindowDays > 365)) throw new TypeError("hot_window_days must be between 1 and 365");
      if (action === "queue_status") return jsonResult(await queueStatus({ ...base, projectId, detailed: args.detailed === true, dry: args.dry === true, ...(hotWindowDays !== undefined ? { hotWindowDays } : {}) }), false);
      if (action === "next") return jsonResult(await nextCard({ ...base, projectId, cardId: optionalString(args.card_id), kinds: args.kinds as MaintenanceCardKind[] | undefined, leaseSeconds: optionalInteger(args.lease_seconds), ...(lane ? { lane } : {}), ...(order ? { order } : {}), ...(hotWindowDays !== undefined ? { hotWindowDays } : {}) }));
      if (action === "release") return jsonResult(await releaseCard({ ...base, cardId: requiredString(args.card_id, "card_id"), leaseToken: requiredString(args.lease_token, "lease_token") }));
      throw new Error("unsupported card action");
  };
  tools.push({
    name: toolName("card"),
    description: "Process inline_maintenance in an isolated subagent; next with inline_turn_event claims explicitly (count up to 5 for a batch). Submit with the same card/lease/turn IDs, or submissions[] for a batch; follow returned cards until stopped. Re-asking returns held cards compact; inline_load refetches input. / 卡片在隔离子代理中处理；AI只蒸馏。",
    inputSchema: { type: "object", required: ["action"], additionalProperties: false, properties: {
      action: { type: "string", enum: ["queue_status", "next", "submit", "release", "inline_claim", "inline_load"] },
      card_id: { type: "string" }, lease_token: { type: "string" }, answer: { type: "object", additionalProperties: true },
      count: { type: "integer", minimum: 1, maximum: 5, description: "next with inline_turn_event: claim up to this many cards at once; returns cards[] plus shared fields." },
      submissions: { type: "array", minItems: 1, maxItems: 5, description: "submit several: [{card_id, lease_token, answer}]; each gets its own result.",
        items: { type: "object", required: ["card_id", "lease_token", "answer"], additionalProperties: false, properties: {
          card_id: { type: "string" }, lease_token: { type: "string" }, answer: { type: "object", additionalProperties: true } } } },
      inline_turn_event: { type: "string", description: "L1 event that owns an in-turn card lease; next claims for this turn, release frees this turn's lease." },
      project: { type: "string" }, workspace_project: { type: "string" },
      client_profile: CLIENT_PROFILE_SCHEMA, kinds: { type: "array", items: { type: "string", enum: ["l2_chunk", "arch_link", "gap_check", "arch_review", "timeline_digest"] } },
      lane: { type: "string", enum: ["all", "hot", "debt"], description: "Queue lane filter: hot (recent window), debt (older backlog), or all." },
      hot_window_days: { type: "integer", minimum: 1, maximum: 365, description: "Age cutoff in days separating hot from debt (default 14)." },
      order: { type: "string", enum: ["default", "hot_first", "oldest"], description: "Card selection order; hot lane defaults to hot_first." },
      lease_seconds: { type: "integer", minimum: 30, maximum: 900 }, dry: { type: "boolean" }, detailed: { type: "boolean", description: "Include scoped L2 backlog and 24-hour throughput statistics." }
    } },
    run: async (args: Record<string, unknown>) => {
      const started = performance.now();
      const timing: MaintenanceCallTiming = { ts: new Date().toISOString(), account: runtime.accountId,
        action: typeof args.action === "string" ? args.action : "unknown", outcome: "error", duration_ms: 0,
        ...(typeof args.card_id === "string" ? { card_id: args.card_id } : {}),
        ...(typeof args.inline_turn_event === "string" ? { inline_turn_event: args.inline_turn_event } : {}) };
      try {
        const stages = timing.stages_ms = {};
        const result = await cardStages.run(stages, () => runCard(args));
        const data = (result.kind === "json" ? result.value : {}) as { ok?: boolean; card_id?: string; card?: { card_id?: string }; code?: string; set_status?: string };
        timing.outcome = data.ok === false ? "rejected" : "ok";
        timing.card_id = data.card_id ?? data.card?.card_id ?? timing.card_id;
        timing.code = data.code; timing.set_status = data.set_status;
        return result;
      } finally {
        timing.duration_ms = Math.round((performance.now() - started) * 1000) / 1000;
        // Timing is metadata only; a logging failure must not turn an accepted write into an apparent failure.
        try { await appendMaintenanceCallTiming(stateRoot, timing); }
        catch { console.error("[litsan] maintenance timing log failed"); }
      }

    }
  });
  return tools;
}
