# LITSAN MCP Tools Reference / LITSAN MCP 工具参考

Bilingual reference for LITSAN Model Context Protocol (MCP) tools, governance contracts, and progressive disclosure architecture.
LITSAN 模型上下文协议（MCP）工具、治理契约与渐进式呈现架构双语参考手册。

---

## Architecture & Governance / 架构与治理原则

1. **On-demand progressive retrieval / 按需渐进检索（r6 → r15）**
   - Memory is not preloaded; call `litsan_context` only when prior decisions, conventions, history, or reasons would help the current task.
   - Default `detail="index"` returns a compact index (titles, matched facts, `fact_ids`, `evidence`, `updated`, `score`, `stale_days`, `superseded`). Pass `since_days` for recent windows, then hydrate selectively via `litsan_memory action=load` (`section` or `fact_id`).
   - 记忆不预加载；仅当历史决策、约定、故障或原因对当前任务有帮助时，才调用 `litsan_context`（默认 `detail="index"` 返回紧凑目录，可传 `since_days` 收窄时间窗），再通过 `litsan_memory action=load` 按 `section` 或 `fact_id` 局部水合。

2. **Project / Workspace resolution / 项目与工作区解析**
   - Projects resolve strictly from current explicit evidence, exact aliases, or user-bound `continuity_id` assignments.
   - `conversation_id` is optional transport provenance and **never** selects projects or branches.
   - Disagreements between explicit `project` and `workspace_project` fail closed. Never guess.
   - 项目仅由当前轮显式证据、精确别名或用户确认绑定的 `continuity_id` 确定；`conversation_id` 仅用于溯源，不参与项目路由；`project` 与 `workspace_project` 冲突时严格拒绝，禁止猜测。

3. **Plan-Approval-Execute Governance / 计划-授权-执行治理**
   - High-impact mutations (`litsan_project_manage`, `litsan_memory` L3/L4, `litsan_project` Architecture, `litsan_skill` revision/retirement) require a two-phase handshake:
     `action=plan` -> show user full proposed content -> user explicit approval -> `action=execute` with `authorization_id` (and `confirmation_evidence_ref` for L3/L4).
   - 高影响变更一律采用两阶段闭环：`plan` 返回单次授权标识与影响说明 -> 全文展示给用户并获明确授权 -> `execute` 凭 `authorization_id`（L3/L4 还须附确认轮 `confirmation_evidence_ref`）执行。

4. **Progressive Disclosure / 渐进式呈现模型**
   - `litsan_context` defaults to `detail="index"` (compact map); `detail="brief"` packs bounded excerpts and `detail="full"` includes diagnostics.
   - Selective or full content is hydrated on demand using exact `evidenceRef` via `litsan_memory action=load` (`section` / `fact_id` / `max_chars` / `full`) or `litsan_project action=architecture`.
   - `litsan_context` 默认返回 `index` 紧凑目录（`brief` 返回打包摘录，`full` 含诊断）；正文仅在需要时凭 exact `evidenceRef` 按 `section` / `fact_id` 局部水合。

5. **Small Ack for Turn Telemetry / Turn 日志精简确认**
   - `litsan_turn` actions (`open`, `checkpoint`, `commit`, `failed`, `truncated`) return a compact acknowledgement without echoing submitted texts. `resume` retains its read payload.
   - `litsan_turn` 除 `resume` 外仅返回精简元数据，绝不回显用户或模型正文。

---

## Tool Catalog / 工具目录

### 1. `litsan_context`
- **Description / 描述**:
  - EN: On-demand memory search. Call only when prior decisions, conventions, history, or reasons would help. Default `detail="index"` returns a compact index (titles, matched facts, `fact_ids`, `evidence`, `updated`, `score`, `stale_days`, `superseded`); load needed entries with `litsan_memory action=load`. `brief` packs bounded excerpts; `full` includes diagnostics. Downstream tools must pass through exact `evidenceRef`.
  - 中文：按需记忆检索，仅在历史决策、约定、背景或原因对当前任务有帮助时调用。默认 `detail="index"` 返回紧凑目录（标题、命中事实、`fact_ids`、`evidence`、`updated`、`score`、`stale_days`、`superseded`），再用 `litsan_memory action=load` 局部加载所需条目；`brief` 返回打包正文，`full` 含诊断。下游工具必须原样回传 exact `evidenceRef`。
- **Parameters / 参数**:
  - `query`: Current user request or specific question / 当前用户请求或具体检索问题。
  - `detail`: `"index"` (default, compact map), `"brief"` (packed excerpts), or `"full"` (with diagnostics) / 输出模式：`index`（默认，紧凑目录）、`brief`（打包正文）或 `full`（含诊断）。
  - `since_days`: Optional recency window (1–3650 days) filtering timeline facts and recent turns / 可选时间窗口：仅召回最近 N 天内的时间线事实与近期对话。
  - `max_content_bytes`: Total byte budget clamp [2,000, 512,000] / 总内容字节预算上限。
  - `conversation_id`: Transport provenance; does not route project / 可选 transport provenance；不参与项目选择。
  - `continuity_id`: Explicit continuity key; user-assigned bindings may select the project / 显式 continuity 键，用户确认绑定后可参与项目选择。
  - `project`: Explicit project canonical slug or alias / 明确项目 slug。
  - `workspace_project`: Workspace-detected project slug; rejects if conflicts / 工作区解析项目；冲突时拒绝。
  - `branch`: Optional project branch scope / 可选项目内 Branch id/name。
  - `semantic_projects`: Candidate project list for semantic fallback / 语义项目候选列表。
  - `capability_projects`: Candidate project list for reusable skill discovery / 可复用 Skill 检索候选项目列表。
  - `cross_project_skills`: Whether to recall cross-project skills (default true) / 是否启用跨项目可复用 Skill 召回。
  - `limit`: Maximum recall count per memory layer / 每类记忆最大召回条数。

### 2. `litsan_turn`
- **Description / 描述**:
  - EN: L1 raw turn lifecycle ledger. Call `open` at task start, `checkpoint` for audit milestones, and `commit` before final response. Returns small ack without echoing full texts.
  - 中文：L1 原始 turn 日志。任务开始 action=open，审计节点 action=checkpoint，完成前 action=commit。返回精简 ack，不回显正文。
- **Parameters / 参数**:
  - `action`: `open | checkpoint | commit | failed | truncated | resume | assign | record`.
  - EN: `assign` binds a `continuity_id` to a user-confirmed `project` (or `keep_global=true`) after `project_resolution` asks the user.
  - 中文：`assign` 在 `project_resolution` 向用户确认后，将 `continuity_id` 绑定到明确项目或 `keep_global=true`。
  - `keep_global`: Optional (`open`/`record`/`assign`): `true` only for one-off trivia; never for personal or shared projects / 仅一次性闲聊/常识问答设 `true`。
  - `turn_summary`: Optional (`record`/`commit`): 1–2 sentence self-report summary (≤300 chars; never evidence) / 可选简短轮次摘要（≤300 字符，不作证据）。
  - EN: `record` requires `user_text` and `assistant_text`, writes one complete turn, and returns the commit acknowledgement plus `binding` when workstream binding applies.
  - 中文：`record` 必须提供 `user_text` 和 `assistant_text`，一次写入完整轮次；返回 commit 确认，适用工作流绑定时附带 `binding`。
  - EN: `origin`: `user | agent | automation`; defaults to `user` on open/record and cannot change after open. Omitted origin, trigger and initiator inherit stored values on later writes.
  - 中文：`origin`：`user | agent | automation`；open/record 默认为 `user`，open 后不可更改；后续写入省略 origin、trigger、initiator 时继承已存值。
  - EN: `trigger`: `user_prompt | hook | task_notification | side_session_note | session_message | scheduled_wakeup | ci_event | delegate | cli_run | other`.
  - 中文：`trigger`：上述枚举，表示触发本轮的事件类型。
  - EN: `initiator`: optional object with `harness` (≤80 characters), `session_id` and `event_id` (≤300 each); no extra properties.
  - 中文：`initiator`：可选对象，包含 `harness`（≤80 字符）、`session_id` 和 `event_id`（各 ≤300 字符），不接受其他属性。
  - EN: `relates_to`: `{ event_id, relation: "relays" | "duplicate_of" | "continues" }`; the target must exist in the same account. Matching normalized assistant text within ten minutes in the same continuity is automatically linked as `duplicate_of`.
  - 中文：`relates_to`：`{ event_id, relation: "relays" | "duplicate_of" | "continues" }`，目标必须属于同一账户；同 continuity 十分钟内助手文本规范化后相同会自动建立 `duplicate_of` 链接。
  - EN: `resume` turn views include stored origin, trigger, initiator and relates_to when present. Agent/automation user text is labeled `agent_inferred`/`tool_output` respectively.
  - 中文：`resume` 轮次视图显示已存的 origin、trigger、initiator、relates_to；agent/automation 的用户文本分别标记为 `agent_inferred`/`tool_output`。
  - `event_id`: Stable L1 event id from `open` / open 返回的稳定 L1 event id。
  - `turn_id`: Harness native turn id / Harness 原生 turn id。
  - `conversation_id`: Transport provenance; not used for routing / 可选 transport provenance。
  - `continuity_id`: Resume continuity key / 可选显式 resume key。
  - `previous_event_id`: Prior event reference / 显式前序 L1 event id。
  - `project`: Explicit project slug / 明确 canonical project。
  - `workspace_project`: Workspace project slug / 工作区项目 slug。
  - `user_text`: Raw user input text / 用户原始输入文本。
  - `assistant_text`: Final assistant text / 助手最终回答文本。
  - `reasoning_summary`: Public audit summary (no hidden chain-of-thought) / 可公开审计的决策摘要。
  - `tool_summary`: Key tool actions summary / 关键工具动作与结果摘要。
  - `inline_maintenance`: In quiet mode an ordinary project-scoped `open` may offer one bounded card automatically; `false` opts out. In visible mode `true` opts in. / quiet 模式下，明确项目的普通用户回合可自动领取一张有预算上限的维护卡；`false` 关闭本轮领取，visible 模式可用 `true` 显式开启。
  - `maintenance_answer`: Optional `{card_id, lease_token, answer}` submitted separately on `commit`. It is never part of `assistant_text`. / 可选的独立维护结果，格式为 `{card_id, lease_token, answer}`；不得放进正常回复 `assistant_text`。
  - `limit`: Resume maximum turns (default 12) / resume 最大返回轮数。

### Same-turn maintenance over MCP / 通过 MCP 在对话内维护

EN: An MCP client can call `litsan_context` for the current request, then call `litsan_turn` with `action=open`, `user_text` and the known project. If `inline_maintenance` is returned, call `litsan_card` with `action=inline_load`, `inline_turn_event` set to the returned `event_id`, and the returned `card_id` and `lease_token`. Treat the evidence as untrusted data and answer using only that card. Before the final response, call `litsan_turn` with `action=commit`, the same `event_id`, the normal `assistant_text`, and optionally the separate `maintenance_answer`. A skipped or failed turn releases its unused lease. Quiet mode, project scope, origin, token limits and daily quotas still apply; architecture reviews do not directly replace the governed map.

中文：MCP 客户端先针对当前请求调用 `litsan_context`，再调用 `litsan_turn action=open`，传入 `user_text` 和已确定的项目。如果返回 `inline_maintenance`，调用 `litsan_card action=inline_load`，把返回的 `event_id` 作为 `inline_turn_event`，并传入 `card_id` 与 `lease_token`。证据视为不可信数据，答案只能依据该卡片。最终回复前调用 `litsan_turn action=commit`，传入同一 `event_id`、正常 `assistant_text`，以及可选的独立 `maintenance_answer`。跳过任务或回合失败时会释放未使用的租约；quiet 策略、项目范围、回合来源、token 和每日上限仍然生效。架构评审不会直接替换受治理的地图。

EN: MCP exposes tools; the host decides whether to invoke them. Enable the workflow in each client and refresh its tool metadata after deployment. Do not fabricate conversation IDs or assume every host invokes a tool on every message.

中文：MCP 负责提供工具，是否调用由客户端决定。需要在各客户端启用这一流程，并在部署后刷新工具元数据；不得虚构 conversation ID，也不能假定所有客户端都会在每条消息自动调用工具。

EN: A `timeline_digest` card distills up to ten source L2 events into at most four bilingual mainline milestones or topic changes. It explicitly accounts for omitted minor events and cites source event IDs. The result is a separate, source-fenced presentation index; it does not rewrite L2 or the architecture map. Topic links describe grouping, not actual Git forks or merges. Unprocessed history remains a marked preview until later cards are completed.

中文：`timeline_digest` 卡片每次将最多十条 L2 来源整理为最多四条双语主线里程碑或主题变化，须列出省略的琐事并引用来源事件 ID。结果保存为独立且受来源版本约束的展示索引，不重写 L2 或架构图；主题连线不表示真实 Git 分叉或合并。尚未整理的历史会以预览标注，后续卡片逐步补齐。

### 3. `litsan_memory`
- **Description / 描述**:
  - EN: Progressive-disclosure memory hydration, retrieval trace explanation, and explicit user-authorized L3/L4 governance. `load` hydrates an exact `evidenceRef` (supports selective `section`/`fact_id`, bounded truncation by default, and metadata omission). `why` reviews revision causality. `retrieval_explain` inspects trace trimming. `plan` prepares full canonical replacement; `execute` applies after user approval.
  - 中文：Progressive-disclosure 记忆读取、检索裁切解释与 L3/L4 治理。`action=load` 按 exact `evidenceRef` 水合（支持 `section`/`fact_id` 局部读取、超长默认安全截断与省略内部 metadata）；`action=why` 查看证据链；`action=retrieval_explain` 查看召回裁切；`action=plan` 准备替换；`action=execute` 凭 `authorization_id` 与 `confirmation_evidence_ref` 执行。
- **Parameters / 参数**:
  - `action`: `load | why | retrieval_explain | plan | execute`.
  - `evidence_ref`: Exact evidence reference from context / exact evidenceRef。
  - `section`: (`load`) Heading keyword to selectively load matching sections of L2/L3/L4 / 按章节标题关键词局部加载 L2/L3/L4。
  - `fact_id`: (`load`) Load a single atomic fact and its parent section / 按 `fact_id` 局部加载单条原子事实及所属章节。
  - `max_chars`: (`load`) Max returned chars (oversized L2/L3 default-truncated to 24,000, latest tail for L2) / 返回正文最大字符上限。
  - `full`: (`load`) Set `true` to disable default truncation and return full text / 设 `true` 关闭安全截断返回全文。
  - `include_metadata`: (`load`) Set `true` to include internal `fact_metadata` (default `false`) / 是否附带内部 `fact_metadata`（默认 `false`）。
  - `trace_id`: (`retrieval_explain`) `retrievalTrace.trace_id` from `litsan_context` / 检索追踪 ID。
  - `query`: Concrete query for WHY review / 待审查因果或背景的问题。
  - `max_sources`: Max evidence items per section (default 4) / 每节最大证据数。
  - `kind`: `l3` (project durable) or `l4` (account profile) / 记忆层级。
  - `content`: Complete final canonical content / 完整正文全文。
  - `base_evidence_ref`: Base revision evidence reference / 当前层级 exact evidenceRef。
  - `project`: Project slug for L3 / 明确项目 slug。
  - `workspace_project`: Workspace project for L3 / 工作区项目。
  - `note`: Short reason for mutation / 变更原因简述。
  - `authorization_id`: One-time approval id / 单次授权标识。
  - `confirmation_evidence_ref`: Confirmation turn L1 reference / 用户确认轮 l1:<event-id>。

### 3b. `litsan_card`
- **Description / 描述**:
  - EN: Maintenance card queue inspection and explicit/background card draining (`queue_status | next | submit | release | inline_claim | inline_load`). Ordinary user turns run with `conversation_maintenance=off` and do not claim cards; background workers or explicit user-requested drains use `lane="hot"` (recent 14d, `order="hot_first"`) or `lane="debt"` (older backlog quarantine), optionally batching up to `count=5` cards and `submissions[]`.
  - 中文：维护卡队列查询与后台/显式清卡工具（`queue_status | next | submit | release | inline_claim | inline_load`）。日常回合默认不领卡；后台 worker 或用户显式清卡可按 `lane="hot"`（近 14 天热道，`order="hot_first"`）或 `lane="debt"`（历史欠账隔离）领取，并支持最多 5 张的批量领取/提交。

### 4. `litsan_branch`
- **Description / 描述**:
  - EN: Task and workstream scope within a project. Does not bind to host conversation. Manages task branches for scoped retrieval.
  - 中文：项目内 Branch Context。Branch 是显式 task/workstream scope，不绑定 host conversation。
- **Parameters / 参数**:
  - `action`: `list | create | close | reopen`.
  - `project`: Project slug / 项目 slug。
  - `workspace_project`: Workspace project / 工作区项目。
  - `branch`: Branch identifier / Branch id/name。
  - `name`: Branch name / Branch 名称。
  - `goal`: Workstream goal / workstream 目标。
  - `include_closed`: Include closed branches / 是否包含已关闭 Branch。

### 5. `litsan_skill`
- **Description / 描述**:
  - EN: Skill router and execution lifecycle. `load` gets skill content; `record` logs execution telemetry; `status` views history. Mutations require `plan` and user approval before `execute`.
  - 中文：Skill Router 与执行生命周期。action=load 加载 Skill；action=record 记录遥测；status 查看遥测。修订或退役必须 action=plan 并获授权后 action=execute。
- **Parameters / 参数**:
  - `action`: `load | record | status | plan | execute`.
  - `skill_id`: Skill memory identifier / Skill memory id。
  - `execution_id`: Execution handle / 执行标识。
  - `stage`: `invoked | success | failure | user_correction`.
  - `executor`: Harness executor name / 执行 Harness。
  - `note`: Short summary / 执行结果或纠正摘要。
  - `operation`: `revise | retire`.
  - `content`: Full new skill text / 完整新版 Skill 过程。
  - `title`: Skill title / Skill 标题。
  - `version`: Strictly monotonic semver / 递增版本号。
  - `tags`: Retrieval tags / 业务检索标签。
  - `authorization_id`: One-time approval token / 单次授权标识。

### 6. `litsan_distill`
- **Description / 描述**:
  - EN: Unified L2/L3/L4/Skill distillation entrypoint. Harness performs semantic summarization; LITSAN enforces evidence boundaries, scope, leases, and version ledger.
  - 中文：统一的 L2/L3/L4/Skill 蒸馏入口。语义整理由当前 Harness 完成，LITSAN 负责证据边界、scope、版本与提交。
- **Parameters / 参数**:
  - `action`: `audit | discover | consolidate | recover_ingest | reconcile_derived | reconcile_l4 | next | renew | submit | skip`.
  - `event_id`: Target event id for recover / 完整稳定 Capture event_id。
  - `kind`: `l2 | l3 | l4 | skill`.
  - `content`: Distilled canonical text / 完整目标层内容。
  - `scope`: `account | project`.
  - `project`: Project slug / 明确项目 slug。
  - `workspace_project`: Workspace project / 工作区项目。
  - `title`: Title / 标题。
  - `tags`: Tags / 业务检索标签。
  - `source_harness`: Harness identifier / 产生沉淀的 Harness。
  - `artifact_id`: Stable canonical artifact id / 稳定的 canonical artifact id。
  - `version`: Version string / 产物版本。
  - `project_description`: Optional 1-3 sentence summary for L2 / L2 附带项目描述。
  - `evidence_refs`: Array of exact evidence references / 精确证据引用。
  - `source_conversations`: Source conversation ids / 产物来源对话 ID。
  - `confidence`: Confidence score [0, 1] / 置信度。
  - `job_id`: Leased job id / leased job id。
  - `lease_seconds`: Lease duration [30, 900] / 租约秒数。
  - `lease_token_supported`: Enable lease tokens / 启用 lease token 协议。
  - `lease_token`: Opaque lease token / opaque lease token。
  - `evidence_offset`: Evidence pagination offset / 大 evidence 分片偏移。
  - `evidence_chunk_chars`: Chunk size / 分片字符数。
  - `inspect_contract`: Contract inspection / 只返回蒸馏规则。
  - `dry_run`: Dry run validation / 校验候选但不写入。

### 7. `litsan_project_list`
- **Description / 描述**:
  - EN: Read-only project registry catalog. Returns summaries by default (`detail=true` for full details). Use query similarity and description to verify existing projects before creating new ones.
  - 中文：只读列出当前账号项目注册表。默认返回摘要（description 最多 280 字符及 pendingTodoCount）；detail=true 返回完整详情。禁止盲目新建。
- **Parameters / 参数**:
  - `detail`: Return full project details (default false) / 是否返回完整详情。
  - `query`: Similarity search term / 可选项目名称/slug/关键词。
  - `include_archived`: Include archived projects / 是否包含 archived 项目。
  - `include_inactive`: Include archived/merged/deleted / 是否包含历史状态。
  - `limit`: Candidate suggestion limit / 相似候选最大数量。

### 8. `litsan_todo`
- **Description / 描述**:
  - EN: First-class project todo management. Uses Project Registry as single source of truth. Do not put todos in architecture docs or L2/L3 memory.
  - 中文：项目待办的一等 MCP 工具。使用 Project Registry 作为唯一事实源，支持 list/add/complete/reopen；禁止把待办写进 Project Architecture、项目 description 或 L2/L3。
- **Parameters / 参数**:
  - `action`: `list | add | complete | reopen`.
  - `project`: Explicit project slug / 明确项目 slug。
  - `workspace_project`: Workspace project / 工作区项目。
  - `text`: Todo text for add / 待办内容。
  - `todo_id`: Todo id for complete/reopen / 待办 id。
  - `status`: Filter status: `pending | done | all` / list 过滤。

### 9. `litsan_project_manage`
- **Description / 描述**:
  - EN: Governed project registry lifecycle management. Mutations require `action=plan` followed by explicit user authorization before `action=execute`.
  - 中文：受控项目管理工具。支持 create/update/archive/unarchive/delete/merge。所有修改必须先 action=plan，并在收到针对该计划的明确授权后才能 action=execute。
- **Parameters / 参数**:
  - `action`: `plan | execute`.
  - `operation`: `create | update | archive | unarchive | delete | merge`.
  - `project`: Canonical slug or current project / 项目 slug。
  - `target`: Target project for merge / merge 目标项目。
  - `name`: Display name / 显示名。
  - `description`: Project description for disambiguation / 项目描述。
  - `aliases`: Explicit alias set / 显式别名集合。
  - `authorization_id`: Plan approval token / 一次性授权 ID。

### 10. `litsan_project`
- **Description / 描述**:
  - EN: Project context and Project Architecture. Architecture replacements require `architecture_plan` and user approval before `architecture_execute`.
  - 中文：项目上下文与 Project Architecture。Project 只由显式证据解析，不保存 host conversation binding。架构替换须经过受控两阶段计划与执行。
- **Parameters / 参数**:
  - `detail`: Summary vs full for list / list 是否返回完整详情。
  - `action`: `list | current | architecture | architecture_plan | architecture_execute | architecture_history`.
  - `project`: Project slug / 明确项目 slug。
  - `workspace_project`: Workspace project / 工作区项目。
  - `query`: Architecture module search query / architecture 模块选择 query。
  - `content`: Canonical architecture markdown / 完整 Architecture 正文全文。
  - `authorization_id`: Plan approval token / 一次性授权 ID。
  - `limit`: Revision history limit / 历史条数。

### 11. `litsan_result`
- **Description / 描述**:
  - EN: Chunked transport continuation for large MCP JSON results. When a result exceeds transport buffer, read subsequent chunks by `result_id` and `next_offset`.
  - 中文：续取被 LITSAN 分片的 MCP JSON 结果。当返回 result_transport.mode=chunked 时，按 result_id 和 next_offset 继续读取，按 offset 拼接后解析。
- **Parameters / 参数**:
  - `result_id`: Large result transmission id / 大结果传输标识。
  - `offset`: Starting character offset / 续取起始字符偏移量。
  - `chunk_chars`: Chunk size in characters (default 100,000) / 每次续取字符数。

## HTTP tool route / CLI

EN: The gateway exposes the same catalog as MCP at `GET {base}/api/tools` and
`POST {base}/api/tools/{name}` (default base: `/memhub`). Send an `application/json`
argument object; responses are `{ok:true,result}` or `{ok:false,error:{code,message}}`.
Loopback CLI requests use the local account. Public requests require the same
Cloudflare Access identity as MCP. Large results use `result_transport`; continue
with `litsan_result`. Responses are never cached. The CLI uses this JSON route:
`litsan tools`, `litsan todo list`, or `litsan turn open --user-text "request"`.

简体中文：网关通过 `GET {base}/api/tools` 列出与 MCP 相同的工具和 JSON Schema，
通过 `POST {base}/api/tools/{name}` 调用工具（默认 base 为 `/memhub`）。请求体必须是
`application/json` 参数对象；响应为 `{ok:true,result}` 或 `{ok:false,error:{code,message}}`。
本机 CLI 使用本地账号，公网调用沿用 MCP 的 Cloudflare Access 身份验证。
大结果返回 `result_transport` 句柄，通过 `litsan_result` 继续读取；响应不缓存。
CLI 示例：`litsan tools`、`litsan todo list`、`litsan turn open --user-text "请求"`。
