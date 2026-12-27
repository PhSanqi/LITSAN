import { toolName } from "../../brand.mjs";
import { jsonResult, type ToolDefinition } from "./shared.js";
import { bindWorkstreamTurn, type WorkstreamDeps } from "../../workstream.js";
import { isWorkstreamEnabled } from "../../workstream-config.js";
import { parseWorkstreamHint, WORKSTREAM_SCHEMA } from "./shared.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { withFileMutationLock } from "../../file-mutation-lock.js";
import { listCaptureEvents } from "../../capture.js";
import { resolveExplicitProjectEvidence } from "../../context-router.js";
import { maybeQueueThresholdDistillation } from "../../distillation-scheduling.js";
import * as maintenanceControl from "../../maintenance-control.js";
import { readMaintenanceStore, withTurnCommitMaintenance, getMaintenanceConfig } from "../../maintenance-store.js";
import { inlineMaintenanceTurnEligible } from "../../core/maintenance/dispatch.js";
import { eventBranchAssignment } from "../../capture-branch-assignments.js";
import { recentL1Continuity, upsertL1Turn, stableTurnEventId } from "../../turn-log.js";
import { assignCaptureProjects, projectClarification } from "../../capture-project-assignments.js";
import { resolveCaptureProject } from "../../capture-project-resolution.js";
import type { SourceContext } from "../../contracts/identity.js";
import { redactSecrets } from "../../secret-redaction.js";
import type { ContextRouterDeps } from "../../context-router.js";
import type { TurnLogDeps } from "../../turn-log.js";
import { requiredString, optionalString, objectRecord, optionalInteger, type CatalogContext, type ToolCallMeta, CLIENT_PROFILE_SCHEMA } from "./shared.js";

export const TURN_SUMMARY_MAX_CHARS = 300;

export interface TurnToolDeps {
  runtime: WorkstreamDeps & TurnLogDeps & ContextRouterDeps & maintenanceControl.MaintenanceDeps["runtime"] & { source: SourceContext };
  context: CatalogContext;
}

export function turnTools(deps: TurnToolDeps): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const { runtime, context: { stateRoot } } = deps;
  tools.push({
    name: toolName("turn"),
    description: "Open each turn with user_text; commit assistant_text before final (record = open+commit). Route only when sure, picking projects by name/description from litsan_project_list: the project the user named or clearly continues; partner/couple content -> the shared couple project; the user's own admin, purchases, devices, network, tools -> the personal project; one-off trivia -> keep_global=true. Otherwise, or if no such project exists, leave empty; on project_resolution ask once, then assign via its continuity_id. Remote: echo continuity_id; cards only with client_profile.execution=delegate.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["open", "checkpoint", "commit", "failed", "truncated", "resume", "assign", "record"], description: "open/checkpoint/commit/failed/truncated/resume/assign/record (record = open+commit in one call)" },
        origin: { type: "string", enum: ["user", "agent", "automation"], description: "Turn origin; defaults to user on open/record." },
        trigger: { type: "string", enum: ["user_prompt", "hook", "task_notification", "side_session_note", "session_message", "scheduled_wakeup", "ci_event", "delegate", "cli_run", "other"] },
        initiator: { type: "object", additionalProperties: false, properties: {
          harness: { type: "string", maxLength: 80 },
          session_id: { type: "string", maxLength: 300 },
          event_id: { type: "string", maxLength: 300 }
        } },
        relates_to: { type: "object", additionalProperties: false, properties: {
          event_id: { type: "string" },
          relation: { type: "string", enum: ["relays", "duplicate_of", "continues"] }
        }, required: ["event_id", "relation"] },
        event_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200 },
        keep_global: { type: "boolean", description: "open/record/assign: true only for casual one-off trivia; never for partner or personal matters." },
        event_id: { type: "string", description: "open 返回的稳定 L1 event id；后续 checkpoint/commit/resume 原样回传" },
        conversation_id: { type: "string", description: "可选 transport provenance；不用于 project/branch 路由" },
        continuity_id: { type: "string", description: "Remote: echo continuity_id from this chat's previous litsan_turn result; never invent. assign binds it." },
        turn_id: { type: "string", description: "Harness 原生 turn id；可替代 event_id 做幂等定位" },
        previous_event_id: { type: "string", description: "显式前序 L1 event id" },
        project: { type: "string", description: "Only if the user named it or the chat clearly continues one known project; never guess. 冲突时拒绝" },
        workspace_project: { type: "string", description: "当前工作区解析出的 project；与 project 冲突时拒绝" },
        workstream: WORKSTREAM_SCHEMA,
        branch: { type: "string", description: "Explicit active project branch id/name; used only by open" },
        user_text: { type: "string", description: "用户原始输入文本" },
        assistant_text: { type: "string", description: "助手最终回答文本" },
        reasoning_summary: { type: "string", description: "可公开审计的决策摘要，不得包含隐藏 chain-of-thought" },
        tool_summary: { type: "string", description: "关键工具动作与结果摘要" },
        client_profile: CLIENT_PROFILE_SCHEMA,
        turn_summary: { type: "string", maxLength: TURN_SUMMARY_MAX_CHARS, description: "Optional, record/commit: 1-2 sentences on what this turn did; a self-report, never evidence." },
        inline_maintenance: { type: "boolean", description: "quiet: auto-offer on open/record/commit; false suppresses auto-offer; true opts in visible mode." },
        maintenance_answer: { type: "object", additionalProperties: true, description: "Separate {card_id, lease_token, answer} from the offered card; never include it in assistant_text." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "resume 最大返回轮数，默认 12" }
      },
      required: ["action"],
      additionalProperties: false
    },
    run: async (args: Record<string, unknown>, meta?: ToolCallMeta) => {
      const action = requiredString(args.action, "action");
      if (!["open", "checkpoint", "commit", "failed", "truncated", "resume", "assign", "record"].includes(action)) {
        throw new TypeError("unsupported turn action");
      }
      const opens = action === "open" || action === "record";
      const completes = action === "commit" || action === "record";
      const transportConversationId = optionalString(args.conversation_id);
      const requestedContinuityId = optionalString(args.continuity_id);
      const remoteTurn = maintenanceControl.remoteMaintenancePlatform(runtime.source.platform);
      if (action === "assign") {
        return jsonResult({ ok: true, ...await assignCaptureProjects({
          stateRoot, accountId: runtime.accountId, projects: runtime.projects, assignedBy: "host",
          project: args.project, keepGlobal: args.keep_global, continuityId: args.continuity_id, eventIds: args.event_ids
        }) });
      }
      if (action === "resume") {
        const resumeEventId = optionalString(args.event_id);
        const event = resumeEventId
          ? (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: resumeEventId, limit: 1 }))[0]
          : undefined;
        if (resumeEventId && !event) throw new Error("capture event not found for account");
        const continuityId = requestedContinuityId ?? transportConversationId ?? event?.continuity_id;
        if (!continuityId) throw new TypeError("resume requires continuity_id, conversation_id, or event_id");
        const turns = await recentL1Continuity({
          stateRoot,
          accountId: runtime.accountId,
          continuityId,
          limit: optionalInteger(args.limit) ?? 12
        });
        return jsonResult({
          continuity_id: continuityId,
          turns,
          incomplete: turns.filter((turn) => turn.status !== "complete")
        });
      }

      if (args.keep_global !== undefined && typeof args.keep_global !== "boolean") throw new TypeError("keep_global must be boolean");
      const keepGlobal = opens && args.keep_global === true;
      if (keepGlobal && (optionalString(args.project) || optionalString(args.workspace_project))) throw new TypeError("provide project or keep_global=true, not both");
      // Remote chats without a transport conversation id link turns by echoing the server-issued continuity_id back.
      // A memhub-unbound continuity is accepted only if it already exists for this account, so it cannot be invented
      // or borrowed from another account; client-owned continuity keys keep working as before.
      let turnContinuityId = requestedContinuityId;
      let continuityReset = false;
      if (opens && remoteTurn && turnContinuityId?.startsWith("memhub-unbound") &&
        !(await listCaptureEvents(stateRoot, runtime.accountId, { continuityId: turnContinuityId, limit: 1 })).length) {
        turnContinuityId = undefined; continuityReset = true;
      }
      // A remote model may name a project this account does not have (a guess, or a personal project another account uses).
      // Never lose the turn for that: record it unassigned and ask the user. Local and hooked callers still get the error.
      const unknownProjects: string[] = [];
      const routedRef = async (value: unknown) => {
        const ref = optionalString(value)?.trim();
        if (!ref || !remoteTurn || await runtime.projects.resolve(runtime.accountId, ref)) return ref;
        unknownProjects.push(ref.slice(0, 80)); return undefined;
      };
      const projectEvidence = await resolveExplicitProjectEvidence(runtime, {
        project: await routedRef(args.project),
        workspaceProject: await routedRef(args.workspace_project)
      });
      const projectId = projectEvidence.projectId ?? undefined;

      const enabled = opens && projectId && await isWorkstreamEnabled(stateRoot, runtime.accountId, projectId);
      const hint = enabled ? parseWorkstreamHint(args.workstream) : undefined;
      if (enabled && projectId && optionalString(args.branch)) {
        const branch = await runtime.branches.resolve(runtime.accountId, projectId, optionalString(args.branch)!, { includeClosed: true });
        if (!branch || !["active", "closing"].includes(branch.status)) throw new Error("unknown active branch");
      }
      const eventId = optionalString(args.event_id);
      const turnId = optionalString(args.turn_id);
      if (!opens && !eventId && !turnId) {
        throw new TypeError(`${action} requires event_id or turn_id`);
      }
      const userText = optionalString(args.user_text);
      const assistantText = optionalString(args.assistant_text);
      const reasoningSummary = optionalString(args.reasoning_summary);
      const toolSummary = optionalString(args.tool_summary);
      if (opens && !userText) throw new TypeError(`${action} requires user_text`);
      if (action === "checkpoint" && !reasoningSummary && !toolSummary) {
        throw new TypeError("checkpoint requires reasoning_summary or tool_summary");
      }
      if (completes && !assistantText) throw new TypeError(`${action} requires assistant_text`);
      const rawTurnSummary = optionalString(args.turn_summary)?.trim();
      if (rawTurnSummary && !completes) throw new TypeError("turn_summary is accepted only on record or commit");
      if (rawTurnSummary && rawTurnSummary.length > TURN_SUMMARY_MAX_CHARS) throw new TypeError(`turn_summary must not exceed ${TURN_SUMMARY_MAX_CHARS} characters`);
      const turnSummary = rawTurnSummary ? redactSecrets(rawTurnSummary).text : undefined;

      const stableEventId = eventId ?? (
        opens && !turnId
          ? `l1_${randomUUID().replaceAll("-", "")}`
          : undefined
      );
      const syntheticConversationId = transportConversationId
        ? undefined
        : stableEventId
          ? `memhub-unbound:${stableEventId}`
          : turnId
            ? `memhub-unbound-turn:${turnId}`
            : undefined;
      const conversationId = transportConversationId ?? syntheticConversationId;
      if (!conversationId) throw new TypeError(`${action} requires conversation_id, event_id, or turn_id`);
      const lookupId = eventId ?? (turnId ? stableTurnEventId(runtime.accountId,
        turnContinuityId ?? conversationId, turnId) : undefined);
      // Serialize deadline creation and lease resumption for concurrent retries of the same turn.
      return withFileMutationLock(join(stateRoot, "maintenance", "turn-dispatch",
        stableTurnEventId(runtime.accountId, "inline", lookupId ?? stableEventId!)), async () => {
      const existingEvent = lookupId ? (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: lookupId, limit: 1 }))[0] : undefined;
      const origin = existingEvent?.provenance?.origin ?? args.origin ?? "user";
      const trigger = existingEvent?.provenance?.trigger ?? args.trigger;
      // Remote clients only record unless they declare an isolated subagent for cards (client_profile.execution=delegate).
      const remote = maintenanceControl.remoteMaintenancePlatform(runtime.source.platform);
      const declaredDelegate = remote ? maintenanceControl.autoPushClientKey(runtime.source, args.client_profile) : undefined;
      const storedDelegate = typeof existingEvent?.provenance?.card_delegate === "string" ? existingEvent.provenance.card_delegate : undefined;
      const delegateKey = storedDelegate ?? declaredDelegate;
      const pushAllowed = !remote || Boolean(delegateKey);
      const pushClient = remote ? delegateKey : maintenanceControl.maintenanceClientKey(runtime.source);
      const clientInfo = remote ? meta?.clientInfo : undefined;
      const maintenanceConfig = completes ? await getMaintenanceConfig(stateRoot).catch(() => undefined) : undefined;
      const completionMaintenance = completes && pushAllowed && (maintenanceConfig?.conversation_maintenance === "quiet" ||
        maintenanceConfig?.conversation_maintenance === "visible" && (args.inline_maintenance === true || existingEvent?.provenance?.inline_maintenance_visible === true)) &&
        (remote || objectRecord(args.client_profile).execution !== "delegate") &&
        args.inline_maintenance !== false && origin === "user" &&
        (trigger === undefined || trigger === "user_prompt");
      const completionReplay = completes && existingEvent?.capture_status === "complete";
      // Replays retain their original deadline; legacy complete captures cannot reopen a maintenance window.
      const maintenanceUntil = existingEvent?.provenance?.inline_maintenance_until ??
        (completionMaintenance && !completionReplay ? new Date(Date.now() + 900000).toISOString() : undefined);
      if (existingEvent && transportConversationId && existingEvent.conversation_id !== transportConversationId) {
        throw new Error("conversation_id does not match the existing event");
      }
      const continuityId = turnContinuityId ?? existingEvent?.continuity_id ?? conversationId;

      const status =
        completes ? "complete" :
        action === "failed" ? "failed" :
        action === "truncated" ? "truncated" :
        action === "checkpoint" ? "partial" :
        "open";
      const result = await upsertL1Turn({
        stateRoot,
        runtime,
        actorId: `mcp:${runtime.source.transport}`,
        turn: {
          ...(stableEventId ? { event_id: stableEventId } : {}),
          host: runtime.source.platform,
          conversation_id: existingEvent?.conversation_id ?? conversationId,
          continuity_id: continuityId,
          ...(turnId ? { turn_id: turnId } : {}),
          ...(optionalString(args.previous_event_id) ? { previous_event_id: optionalString(args.previous_event_id) } : {}),
          ...(projectId ? { project_hint: projectId } : {}),
          ...(userText ? { user_text: userText } : {}),
          ...(assistantText ? { assistant_text: assistantText } : {}),
          ...(reasoningSummary ? { reasoning_summary: reasoningSummary } : {}),
          ...(toolSummary ? { tool_summary: toolSummary } : {}),
          capture_status: status,
          provenance: {
            ...Object.fromEntries(["origin", "trigger", "initiator", "relates_to"]
              .filter(key => args[key] !== undefined).map(key => [key, args[key]])),
            ...(maintenanceUntil ? { inline_maintenance_until: maintenanceUntil } : {}),
            ...(args.inline_maintenance === true ? { inline_maintenance_visible: true } : {}),
            // First value wins so retries never conflict; telemetry only, no behaviour depends on the client name.
            ...(declaredDelegate && !storedDelegate ? { card_delegate: declaredDelegate } : {}),
            ...(turnSummary && existingEvent?.provenance?.turn_summary === undefined ? { turn_summary: { text: turnSummary, source_kind: "agent_inferred" } } : {}),
            ...(remote && runtime.source.clientAgent && existingEvent?.provenance?.client_agent === undefined ? { client_agent: runtime.source.clientAgent } : {}),
            ...(clientInfo?.name && existingEvent?.provenance?.client_name === undefined ? { client_name: String(clientInfo.name).slice(0, 100) } : {}),
            ...(clientInfo?.version && existingEvent?.provenance?.client_version === undefined ? { client_version: String(clientInfo.version).slice(0, 60) } : {}),
            ...(remote && meta?.sessionId && existingEvent?.provenance?.mcp_session_id === undefined ? { mcp_session_id: String(meta.sessionId).slice(0, 120) } : {}),
            platform: runtime.source.platform,
            transport: runtime.source.transport,
            principal: runtime.source.principalId,
            connection: runtime.source.connectionId,
            transport_conversation_id_available: existingEvent?.provenance?.transport_conversation_id_available ?? Boolean(transportConversationId)
          }
        }
      });
      // keep_global on open/record is the model's confident "no project"; it is an ordinary host assignment of this event.
      if (keepGlobal && !result.project_id) await assignCaptureProjects({ stateRoot, accountId: runtime.accountId, projects: runtime.projects,
        assignedBy: "host", keepGlobal: true, eventIds: [result.turn.event_id] });
      const bindingProject = result.project_id ?? projectId;
      const binding = opens && bindingProject && await isWorkstreamEnabled(stateRoot, runtime.accountId, bindingProject)
        ? await bindWorkstreamTurn({ runtime, stateRoot, projectId: bindingProject, eventId: result.turn.event_id,
            branch: optionalString(args.branch), hint: enabled ? hint : parseWorkstreamHint(args.workstream), now: new Date().toISOString() }) : undefined;
      const inlineOwner = maintenanceControl.inlineTurnOwner(result.turn.event_id);
      let inlineMaintenance: unknown;
      let maintenanceDispatch: unknown;
      if (action === "open" && pushAllowed && args.inline_maintenance !== false && result.project_id && (args.origin ?? "user") === "user" &&
        (args.inline_maintenance === true || args.trigger === undefined || args.trigger === "user_prompt")) {
        try {
          const selected = await maintenanceControl.claimInlineMaintenance({ stateRoot, runtime, projectId: result.project_id!,
            eventId: result.turn.event_id, branchId: binding?.id ?? "main",
            profile: args.client_profile, allowVisible: args.inline_maintenance === true, resumeOnly: !result.created,
            client: pushClient });
          inlineMaintenance = selected.card ?? undefined;
          maintenanceDispatch = selected.dispatch;
        } catch (error) { console.error("[litsan] inline maintenance open:", error); }
      }
      let distillation: unknown;
      let distillation_queue_error: string | undefined;
      let maintenance: Awaited<ReturnType<typeof maintenanceControl.offerForCommit>>;
      let hadInlineCard = false;
      if (completes || action === "failed" || action === "truncated") {
        try {
          hadInlineCard = (await readMaintenanceStore(stateRoot, runtime.accountId)).cards.some(c =>
            c.lease?.owner === inlineOwner || c.inline_receipt?.event_id === result.turn.event_id);
        } catch (error) { console.error("[litsan] inline maintenance lookup:", error); }
      }
      const changedCommit = completes && (result.created || result.updated || result.ingestion !== undefined);
      if (changedCommit) {
        try {
          await withTurnCommitMaintenance(stateRoot, runtime.accountId, async () => {
            if (result.turn.ingested && result.project_id) {
              try {
                distillation = await maybeQueueThresholdDistillation({
                  stateRoot,
                  accountId: runtime.accountId,
                  projectId: result.project_id
                });
              } catch (error) {
                distillation_queue_error = error instanceof Error ? error.message : String(error);
                console.error("[litsan] turn distillation queue:", distillation_queue_error);
              }
            }
            if (pushAllowed && !completionMaintenance && args.maintenance_answer === undefined && args.inline_maintenance === undefined && !hadInlineCard) maintenance = await maintenanceControl.offerForCommit({
              stateRoot, runtime, harness: runtime.source.platform ?? "mcp-harness", profile: args.client_profile,
              turn: { ingested: Boolean(result.turn.ingested), projectId: result.project_id, assistantChars: (result.turn.assistant_text ?? "").length,
                toolSummaryChars: (result.turn.tool_summary ?? "").length, continuityId: result.turn.continuity_id }
            });
          });
        } catch (error) {
          distillation = undefined;
          maintenance = undefined;
          distillation_queue_error = error instanceof Error ? error.message : String(error);
          console.error("[litsan] turn distillation queue:", distillation_queue_error);
        }
      }
      let maintenanceResult: unknown;
      if (completes && args.maintenance_answer !== undefined) {
        const sidecar = objectRecord(args.maintenance_answer);
        try {
          const cardId = optionalString(sidecar.card_id), leaseToken = optionalString(sidecar.lease_token);
          if (!result.turn.ingested || !result.project_id) maintenanceResult = { ok: false, code: "turn_not_ingested" };
          else if (!cardId || !leaseToken || !Object.hasOwn(sidecar, "answer")) maintenanceResult = { ok: false, code: "schema_invalid" };
          else {
            const branch = await eventBranchAssignment(stateRoot, runtime.accountId, result.turn.event_id);
            maintenanceResult = await maintenanceControl.submitCard({ stateRoot, runtime, harness: inlineOwner,
              profile: { execution: "inline" }, cardId, leaseToken, answer: sidecar.answer, project: result.project_id,
              inlineTurnId: result.turn.event_id, inlineBranchId: branch?.branch_id ?? "main" });
          }
        } catch (error) {
          console.error("[litsan] inline maintenance submit:", error);
          maintenanceResult = { ok: false, code: "processing_error" };
        }
      }
      if ((completes && !(completionMaintenance && typeof maintenanceUntil === "string" && Date.parse(maintenanceUntil) > Date.now())) || action === "failed" || action === "truncated") {
        try {
          // A batch claim can hold several leases; release every one this turn still holds.
          const held = (await readMaintenanceStore(stateRoot, runtime.accountId)).cards.filter(c => c.status === "leased" && c.lease?.owner === inlineOwner);
          for (const card of held) if (card.lease) await maintenanceControl.releaseCard({ stateRoot, runtime, harness: inlineOwner, profile: { execution: "inline" },
            cardId: card.card_id, leaseToken: card.lease.token });
        } catch (error) { console.error("[litsan] inline maintenance release:", error); }
      }
      const sidecarAccepted = maintenanceResult && objectRecord(maintenanceResult).ok === true && !objectRecord(maintenanceResult).merge_error;
      if (completionMaintenance && (args.maintenance_answer === undefined || sidecarAccepted) && result.project_id && result.turn.ingested) {
        const stored = (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: result.turn.event_id, limit: 1 }))[0];
        if (stored && inlineMaintenanceTurnEligible(stored)) try {
          const branch = await eventBranchAssignment(stateRoot, runtime.accountId, result.turn.event_id);
          const selected = await maintenanceControl.claimInlineMaintenance({ stateRoot, runtime, projectId: result.project_id,
            eventId: result.turn.event_id, branchId: branch?.branch_id ?? "main", profile: args.client_profile,
            allowVisible: args.inline_maintenance === true || stored.provenance?.inline_maintenance_visible === true,
            resumeOnly: completionReplay, hydrate: true, client: pushClient });
          inlineMaintenance = selected.card ?? undefined;
          maintenanceDispatch = selected.dispatch;
        } catch (error) {
          console.error("[litsan] completion maintenance:", error);
          maintenanceDispatch = { reason: "allocation_unavailable" };
        }
      }
      const maintenanceWaiting = completes ? await maintenanceControl.maintenanceWaiting({
        stateRoot, runtime, projectId: result.project_id
      }) : undefined;
      let distillationAck: { queued: boolean; job_id?: string } | undefined;
      if (distillation) {
        const rec = objectRecord(distillation);
        const jobs = Array.isArray(rec.jobs) ? rec.jobs : [];
        const firstJob = jobs.length > 0 ? objectRecord(jobs[0]) : undefined;
        const jobId = typeof firstJob?.job_id === "string" ? firstJob.job_id : undefined;
        distillationAck = {
          queued: Boolean(rec.queued || jobs.length > 0),
          ...(jobId ? { job_id: jobId } : {})
        };
      }
      const storedEvent = (opens || completes) && !result.project_id
        ? (await listCaptureEvents(stateRoot, runtime.accountId, { eventId: result.turn.event_id, limit: 1 }))[0] : undefined;
      const resolution = storedEvent ? await resolveCaptureProject(storedEvent,
        ref => runtime.projects.resolve(runtime.accountId, ref), stateRoot) : undefined;
      const unknownClarification = storedEvent && unknownProjects.length && resolution?.source !== "keep_global" ? {
        status: "ask_user", project_unknown: unknownProjects[0],
        candidates: (await runtime.projects.suggest(runtime.accountId, unknownProjects[0]!, 3).catch(() => []))
          .map(p => ({ project: p.projectId, name: p.name, similarity: Number(p.similarity.toFixed(2)) })),
        ask: { zh: "这轮归哪个项目，还是保持全局？", en: "Which project, or keep global?" },
        how_to_answer: `litsan_turn action=assign project=<slug> continuity_id=${storedEvent.continuity_id} (or keep_global=true)`
      } : undefined;
      const clarification = unknownClarification ?? (storedEvent && resolution?.source !== "keep_global"
        ? await projectClarification({ stateRoot, accountId: runtime.accountId, projects: runtime.projects,
            text: storedEvent.user_text ?? "", candidate: resolution?.candidate,
            continuityId: storedEvent.continuity_id, rateLimit: true, remote: remoteTurn }) : undefined);
      return jsonResult({
        ok: true,
        action,
        turn_id: turnId ?? result.turn.turn_id ?? null,
        event_id: result.turn.event_id ?? stableEventId ?? null,
        continuity_id: result.turn.continuity_id,
        status: result.turn.status,
        project_id: result.project_id ?? projectId ?? null,
        ingested: Boolean(result.turn.ingested),
        ...(binding ? { branch: binding } : {}),
        ...(clarification ? { project_resolution: clarification } : {}),
        ...(distillationAck ? { distillation: distillationAck } : {}),
        ...(distillation_queue_error ? { distillation_queue_error } : {}),
        ...(maintenance ? { maintenance } : {}),
        ...(inlineMaintenance ? { inline_maintenance: inlineMaintenance } : {}),
        ...(maintenanceDispatch ? { maintenance_dispatch: maintenanceDispatch } : {}),
        ...(maintenanceResult ? { maintenance_result: maintenanceResult } : {}),
        transport_conversation_id: transportConversationId ?? null,
        ...(continuityReset ? { continuity_reset: "unknown continuity_id ignored; a new one was issued" } : {}),
        ...(maintenanceWaiting ? { maintenance_waiting: maintenanceWaiting } : {})
      });
      });
    }
  });
  return tools;
}
