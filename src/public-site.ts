// Public LITSAN site: product landing (one clickable structure diagram) and /docs.
// Self-contained HTML/CSS/JS. It does not share CSS with the authenticated console
// (webUiCss in web-ui.ts), so console styling cannot regress through this file.
// Every example on these pages is fictional and labelled as such; the diagram
// only shows structure documented in README.md (Memory model / Runtime).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { webPath } from "./gateway-http.js";

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
/** Inline bilingual text. Both spans are rendered; the script shows one. */
function t(zh: string, en: string): string {
  return `<span data-lang-block="zh">${zh}</span><span data-lang-block="en" hidden>${en}</span>`;
}
/** Block-level bilingual content. */
function tb(zh: string, en: string, tag = "div"): string {
  return `<${tag} data-lang-block="zh">${zh}</${tag}><${tag} data-lang-block="en" hidden>${en}</${tag}>`;
}

const GITHUB = "https://github.com/PhSanqi/LITSAN";
const MEMMY = "https://github.com/MemTensor/memmy-agent";

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------

function siteHead(title: string, description: string): string {
  return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#f7f4ee"><title>${esc(title)}</title><meta name="description" content="${esc(description)}"><style>${siteCss()}</style></head>`;
}

function siteHeader(basePath: string, active: "home" | "docs"): string {
  const r = (p: string) => esc(webPath(basePath, p));
  const links = `<a href="${r("")}#how">${t("结构", "How it works")}</a><a href="${r("/docs")}"${active === "docs" ? ' aria-current="page" class="is-active"' : ""}>${t("文档", "Docs")}</a><a href="${r("/docs/install")}">${t("安装", "Install")}</a><a href="${GITHUB}">GitHub</a>`;
  return `<a class="skip-link" href="#main-content">Skip to content</a><header class="s-header"><div class="s-header-inner"><a class="s-brand" href="${r("")}"><img src="${r("/assets/logo-mark.png")}" width="639" height="609" alt=""><b>LITSAN</b></a><nav class="s-nav" aria-label="Site">${links}</nav><div class="s-actions"><a class="s-btn s-btn-primary s-hide-sm" href="${r("/docs/install")}">${t("安装 LITSAN", "Install LITSAN")}</a><a class="console-entry" href="${r("/user")}">${t("进入管理台", "Open console")}</a><button id="theme-toggle" class="s-toggle" type="button" aria-label="Theme">暗色</button><button id="lang-toggle" class="s-toggle" type="button" aria-label="Switch to English">EN</button><button id="mobile-menu-toggle" class="s-toggle s-menu-btn" type="button" aria-expanded="false" aria-controls="s-mobile-menu" aria-label="Menu">☰</button></div></div><nav id="s-mobile-menu" class="s-mobile-menu" hidden aria-label="Site">${links}<a href="${r("/docs/install")}">${t("安装 LITSAN", "Install LITSAN")}</a></nav></header>`;
}

function siteFooter(basePath: string): string {
  const r = (p: string) => esc(webPath(basePath, p));
  return `<footer class="s-footer"><div class="s-footer-inner"><a class="s-brand" href="${r("")}"><img src="${r("/assets/logo-mark.png")}" width="639" height="609" alt="" loading="lazy"><b>LITSAN</b></a><p>${t("Let Information Take Shape As Needed · 自托管的 AI 项目记忆 · MIT 许可", "Let Information Take Shape As Needed · self-hosted project memory for AI · MIT licensed")}</p><nav aria-label="Footer"><a href="${r("/docs")}">${t("文档", "Docs")}</a><a href="${r("/docs/install")}">${t("安装", "Install")}</a><a href="${r("/docs/privacy")}">${t("隐私", "Privacy")}</a><a href="${r("/docs/troubleshooting")}">${t("排错", "Troubleshooting")}</a><a href="${GITHUB}">GitHub</a></nav></div></footer>`;
}

// ---------------------------------------------------------------------------
// Landing
// ---------------------------------------------------------------------------

type NodeId = "clients" | "gateway" | "l1" | "l2" | "l3" | "l4" | "skill" | "scope" | "rank" | "capsule" | "core";

function node(id: NodeId, cls: string, label: string, sub: string, extra = ""): string {
  return `<button type="button" class="d-node ${cls}" data-node="${id}" aria-controls="d-panel" ${extra}><b>${label}</b>${sub ? `<small>${sub}</small>` : ""}</button>`;
}

// Fictional example used by the Filter (L1 → L4) panels.
const EXAMPLE_TURNS: Array<{ n: number; zh: string; en: string; layer: number; note: [string, string][] }> = [
  { n: 1, zh: "用户：把登录页按钮改成蓝色。 助手：已改好，见 login.css。", en: "User: make the login button blue. Assistant: done, see login.css.", layer: 2,
    note: [["记成一条时间线事件：11-02 登录按钮改为蓝色。", "Recorded as one timeline event: 11-02 login button changed to blue."], ["一次性改动，不是长期规则，停在 L2。", "A one-off change, not a lasting rule — stays in L2."]] },
  { n: 2, zh: "用户：以后改接口都先写测试，再改代码。", en: "User: from now on, write the test before changing any API.", layer: 3,
    note: [["时间线：11-02 约定接口改动先写测试。", "Timeline: 11-02 agreed to write tests before API changes."], ["成为本项目规则：接口改动先写测试。", "Becomes a project rule: tests before API changes."], ["只在 Atlas 出现过，不升到 L4。", "Seen only in Atlas, so it does not reach L4."]] },
  { n: 3, zh: "用户：今天先到这儿，谢谢。", en: "User: that's it for today, thanks.", layer: 1,
    note: [["闲聊，没有改变项目状态，不进时间线。原话仍留在 L1 作证据。", "Small talk; it changes nothing in the project, so it never enters the timeline. The raw turn stays in L1 as evidence."]] },
  { n: 4, zh: "助手：v0.3 已发布到测试环境，回滚用 rollback.sh。", en: "Assistant: v0.3 is on staging; roll back with rollback.sh.", layer: 3,
    note: [["时间线：11-03 v0.3 发布到测试环境。", "Timeline: 11-03 v0.3 released to staging."], ["更新当前事实：现在是 v0.3，回滚脚本 rollback.sh。", "Updates the current truth: now on v0.3, rollback via rollback.sh."], ["项目内事实，不升到 L4。", "Project-specific, so it does not reach L4."]] },
  { n: 5, zh: "用户：回复我都用简体中文。", en: "User: always reply to me in Simplified Chinese.", layer: 4,
    note: [["时间线：11-03 用户说明回复语言。", "Timeline: 11-03 user set the reply language."], ["成为本项目偏好：回复用简体中文。", "Becomes a project preference: reply in Simplified Chinese."], ["另一个项目 Beacon 的 L3 里也有同样偏好，于是成为跨项目画像。", "The other project, Beacon, has the same preference in its L3, so it becomes part of the cross-project profile."]] }
];

function filterPanel(layer: 1 | 2 | 3 | 4): string {
  const head: Record<number, [string, string, string, string, string, string, string, string]> = {
    1: ["L1 · 原始证据", "L1 · Source evidence", "原话全部保留，不做取舍。每条带来源：哪个 AI、哪台设备、什么时间。", "Every turn is kept verbatim, with provenance: which AI, which device, when.", "来自 AI 客户端写入的对话（捕获）", "Conversation turns written by AI clients (capture)", "审计、追溯，以及后面各层的蒸馏", "Audit, tracing, and distilling the layers above"],
    2: ["L2 · 项目时间线", "L2 · Project chronology", "按时间整理“项目里发生了什么”。只收改变项目状态的事。", "What happened in the project, in time order. Only things that change project state.", "L1 证据，按项目分开", "L1 evidence, per project", "回答“项目做到哪里了”", "Answering “where did the project leave off”"],
    3: ["L3 · 项目规则与当前事实", "L3 · Project rules & current truth", "从时间线里提炼长期有效的规则、偏好、经验和当前事实。", "Lasting rules, preferences, lessons and the current truth, distilled from the timeline.", "L2 时间线", "The L2 timeline", "每次在这个项目里开始工作时先读", "Read first whenever work starts in this project"],
    4: ["L4 · 跨项目画像", "L4 · Cross-project profile", "只有在多个项目里都成立的稳定特点，才会进到账号级画像。", "Only stable traits that hold across several projects enter the account-level profile.", "多个项目的 L3", "L3 of several projects", "任何项目都能用到的个人习惯", "Personal habits that apply in any project"]
  };
  const h = head[layer]!;
  const rows = EXAMPLE_TURNS.map((turn) => {
    const kept = turn.layer >= layer;
    const note = layer === 1 ? null : turn.note[Math.min(layer - 2, turn.note.length - 1)] ?? null;
    const status = kept ? `<span class="f-tag f-keep">${t("保留", "kept")}</span>` : `<span class="f-tag f-stop">${t(`停在 L${turn.layer}`, `stays in L${turn.layer}`)}</span>`;
    const detail = layer === 1
      ? `<small>${t(turn.n === 3 ? turn.note[0]![0] : "原话作为证据保存。", turn.n === 3 ? turn.note[0]![1] : "Saved verbatim as evidence.")}</small>`
      : kept ? `<small>${t(note![0], note![1])}</small>` : `<small>${t(turn.note[turn.note.length - 1]![0], turn.note[turn.note.length - 1]![1])}</small>`;
    return `<li class="${kept ? "is-kept" : "is-stopped"}"><span class="f-n">#${turn.n}</span><div><p>${t(esc(turn.zh), esc(turn.en))}</p>${detail}</div>${status}</li>`;
  }).join("");
  const steps = [1, 2, 3, 4].map((n) => `<button type="button" class="f-step${n === layer ? " is-on" : ""}" data-node="l${n}"${n === layer ? ' aria-current="step"' : ""}>L${n}</button>`).join(`<span class="f-arrow" aria-hidden="true">→</span>`);
  return `<div class="p-kicker">${t("写入 · 筛选：留下什么", "Write · Filter: what to keep")}</div><h3>${t(h[0], h[1])}</h3><p class="p-lead">${t(h[2], h[3])}</p><dl class="p-facts"><div><dt>${t("来自", "From")}</dt><dd>${t(h[4], h[5])}</dd></div><div><dt>${t("用于", "Used for")}</dt><dd>${t(h[6], h[7])}</dd></div></dl><div class="f-steps" role="group" aria-label="Layer">${steps}</div><div class="p-example"><div class="p-example-head">${t("虚构示例 · 项目 Atlas Demo 的 5 条对话", "Fictional example · 5 turns from project Atlas Demo")}</div><ol class="f-list">${rows}</ol></div>`;
}

// Fictional retrieval candidates. Byte sizes are computed in the browser from the
// visible text, so the numbers on the page are exactly the size of what is shown.
const CANDIDATES: Array<{ project: "atlas" | "beacon" | "account"; layer: string; zh: string; en: string }> = [
  { project: "atlas", layer: "L3", zh: "Atlas 规则：接口改动先写测试。当前事实：v0.3 在测试环境，回滚用 rollback.sh。", en: "Atlas rules: write tests before API changes. Current truth: v0.3 is on staging; roll back with rollback.sh." },
  { project: "atlas", layer: "L2", zh: "Atlas 时间线：11-02 登录按钮改为蓝色；11-02 约定接口先写测试；11-03 v0.3 发布到测试环境。", en: "Atlas timeline: 11-02 login button changed to blue; 11-02 agreed tests-first for APIs; 11-03 v0.3 released to staging." },
  { project: "atlas", layer: "L1", zh: "Atlas 最新原话（尚未蒸馏）：用户：明天先修登录页在手机上的布局。", en: "Atlas latest raw turn (not yet distilled): User: tomorrow, fix the login page layout on mobile first." },
  { project: "beacon", layer: "L3", zh: "Beacon 规则：数据导出只用 CSV。当前事实：v1.2 已上线。", en: "Beacon rules: data exports are CSV only. Current truth: v1.2 is live." },
  { project: "beacon", layer: "L2", zh: "Beacon 时间线：10-28 v1.2 上线；10-30 修复导出编码问题。", en: "Beacon timeline: 10-28 v1.2 went live; 10-30 fixed an export encoding bug." },
  { project: "beacon", layer: "L1", zh: "Beacon 最新原话（尚未蒸馏）：用户：下周加一个导出进度条。", en: "Beacon latest raw turn (not yet distilled): User: next week, add an export progress bar." },
  { project: "account", layer: "L4", zh: "跨项目画像：回复用简体中文。", en: "Cross-project profile: reply in Simplified Chinese." }
];

function retrievePanel(step: 1 | 2 | 3): string {
  const stepText: Array<[string, string, string, string]> = [
    ["先确定账号和项目", "Resolve account and project first", "在找任何记忆之前，先确定“这是谁、在做哪个项目”。别的项目的记忆从一开始就不是候选。项目不明确时会询问，而不是猜。", "Before looking up anything, LITSAN settles who is asking and which project this is. Other projects' memory is never a candidate. When the project is unclear it asks instead of guessing."],
    ["只在合法候选里排序", "Rank only the legal candidates", "在本项目的 L3、L2、新近 L1 和账号级 L4 里，按与当前请求的相关程度排序。", "Within this project's L3, L2, recent L1 and the account-level L4, candidates are ranked by relevance to the current request."],
    ["按预算打包成上下文胶囊", "Pack a context capsule within a budget", "按排序依次放入，直到用完字节预算；放不下的会在结果里注明被截断或丢弃，不会悄悄消失。", "Items go in by rank until the byte budget is used up; anything that does not fit is reported as truncated or dropped, never silently lost."]
  ];
  const steps = stepText.map((s, i) => `<li class="${i + 1 === step ? "is-on" : ""}"><button type="button" data-node="${["scope", "rank", "capsule"][i]}"${i + 1 === step ? ' aria-current="step"' : ""}><span class="r-num">${i + 1}</span><span><b>${t(s[0], s[1])}</b><small>${t(s[2], s[3])}</small></span></button></li>`).join("");
  return `<div class="p-kicker">${t("读取 · 取回：取回什么", "Read · Retrieve: what to fetch")}</div><h3>${t(stepText[step - 1]![0], stepText[step - 1]![1])}</h3><ol class="r-steps">${steps}</ol>${retrieveDemo(step)}`;
}

function retrieveDemo(step: number): string {
  const items = CANDIDATES.map((c, i) => `<li class="r-item" data-project="${c.project}" data-rank="${i}"><span class="r-layer">${c.layer}</span><div class="r-text">${t(esc(c.zh), esc(c.en))}</div><span class="r-state"><span class="r-bytes"></span><span class="r-why"></span></span></li>`).join("");
  return `<div class="p-example r-demo" data-retrieve-demo><div class="p-example-head">${t("动手试试 · 虚构的两个项目", "Try it · two fictional projects")}</div><div class="r-controls"><div class="r-field" role="radiogroup" aria-label="Project"><span>${t("当前项目", "Current project")}</span><label><input type="radio" name="r-project-${step}" value="atlas" checked> Atlas Demo</label><label><input type="radio" name="r-project-${step}" value="beacon"> Beacon Demo</label></div><label class="r-field r-budget"><span>${t("字节预算", "Byte budget")} <output data-r-budget-out>360</output> B</span><input type="range" min="120" max="720" step="20" value="360" data-r-budget aria-label="Byte budget"></label></div><div class="r-meter" aria-hidden="true"><span data-r-meter></span></div><p class="r-summary" data-r-summary aria-live="polite"></p><ol class="r-list">${items}</ol><p class="p-note">${t("字节数由浏览器按当前显示的文字实时计算（UTF-8）。为了演示把预算缩小了；真实的 <code>litsan_context</code> 默认 8000 字节，可在 2000–512000 之间设置，排序用的是语义与关键词混合打分，这里固定为示例顺序。", "Byte counts are computed live by your browser from the text shown (UTF-8). The budget is scaled down for the demo; the real <code>litsan_context</code> defaults to 8000 bytes and accepts 2000–512000. Real ranking mixes semantic and keyword scores; here the order is fixed for the example.")}</p></div>`;
}

function clientsPanel(): string {
  const tabs: Array<[string, string, string, string, string]> = [
    ["claude", "Claude Code", "通过 MCP 连接。Local 版直接连本机 <code>http://127.0.0.1:3001/mcp</code>；Server 版连你经过认证的地址。", "Connects over MCP. Local Edition talks to <code>http://127.0.0.1:3001/mcp</code> on the same machine; Server Edition uses your authenticated address.", ""],
    ["codex", "Codex", "同样通过 MCP 连接，和 Claude Code 用同一个地址、同一个账号。", "Also connects over MCP — same address, same account as Claude Code.", ""],
    ["chatgpt", "ChatGPT", "托管型客户端，需要 Server 版：MCP 只通过经过认证的反向代理（例如 Cloudflare Access）对外开放。", "A hosted client, so it needs Server Edition: MCP is exposed only through an authenticated reverse proxy such as Cloudflare Access.", ""]
  ];
  const tabButtons = tabs.map((tab, i) => `<button type="button" role="tab" class="c-tab${i === 0 ? " is-on" : ""}" data-client="${tab[0]}" aria-selected="${i === 0}">${tab[1]}</button>`).join("");
  const tabBodies = tabs.map((tab, i) => `<p class="c-body" data-client-body="${tab[0]}"${i === 0 ? "" : " hidden"}>${t(tab[2], tab[3])}</p>`).join("");
  return `<div class="p-kicker">${t("入口 · AI 客户端", "Entry · AI clients")}</div><h3>${t("三个 AI，同一份项目记忆", "Three AIs, one project memory")}</h3><p class="p-lead">${t("不管从哪个 AI 进来，都是同一个人、同一个项目。客户端和设备只记作“来源”，不会被拆成不同的用户。", "Whichever AI you come from, it is the same person and the same project. The client and device are recorded only as provenance; they never become separate users.")}</p><div class="c-tabs" role="tablist" aria-label="Client">${tabButtons}</div>${tabBodies}<div class="p-example"><div class="p-example-head">${t("三个客户端发出的是同一个调用", "All three send the same call")}</div><pre class="p-code"><code>litsan_context({
  project: "atlas-demo",
  query: "${t("接着做登录页", "continue the login page")}",
  max_content_bytes: 8000
})</code></pre><p class="p-note">${t("返回的是同一份上下文胶囊，所以昨天在 Codex 里做到的地方，今天在 Claude Code 里可以直接接上。（示例项目为虚构。）", "They get back the same context capsule, so where you stopped in Codex yesterday is where Claude Code picks up today. (Example project is fictional.)")}</p></div>`;
}

function simplePanel(kicker: [string, string], title: [string, string], lead: [string, string], facts: Array<[string, string, string, string]>, link?: { href: string; zh: string; en: string }): string {
  return `<div class="p-kicker">${t(kicker[0], kicker[1])}</div><h3>${t(title[0], title[1])}</h3><p class="p-lead">${t(lead[0], lead[1])}</p><dl class="p-facts">${facts.map((f) => `<div><dt>${t(f[0], f[1])}</dt><dd>${t(f[2], f[3])}</dd></div>`).join("")}</dl>${link ? `<a class="p-link" href="${esc(link.href)}">${t(link.zh, link.en)} →</a>` : ""}`;
}

function landingPanels(basePath: string): string {
  const r = (p: string) => webPath(basePath, p);
  const panels: Record<NodeId | "intro", string> = {
    intro: `<div class="p-kicker">${t("怎么读这张图", "How to read this diagram")}</div><h3>${t("点图上的任意一块", "Click any part of the diagram")}</h3><p class="p-lead">${t("这张图只画 LITSAN 文档里写明的结构。左边是<b>筛选</b>：对话写进来以后，哪些值得长期留下；右边是<b>取回</b>：下一次开工时，取哪些、取多少。", "The diagram only shows structure documented for LITSAN. The left lane is <b>filtering</b>: once conversation is written in, what is worth keeping. The right lane is <b>retrieval</b>: when work resumes, what to fetch and how much.")}</p><div class="p-chips"><button type="button" data-node="clients">${t("AI 客户端", "AI clients")}</button><button type="button" data-node="gateway">${t("LITSAN 网关", "LITSAN gateway")}</button><button type="button" data-node="l1">${t("筛选 L1→L4", "Filter L1→L4")}</button><button type="button" data-node="capsule">${t("取回与预算", "Retrieve & budget")}</button><button type="button" data-node="core">Memory Core</button></div>`,
    clients: clientsPanel(),
    gateway: simplePanel(["中枢", "Hub"], ["LITSAN 网关", "LITSAN gateway"], ["运行在你自己的电脑（Local 版）或服务器（Server 版）上。它管身份、项目边界、证据来源、取回和写入记账。", "Runs on your own computer (Local Edition) or server (Server Edition). It owns identity, project scope, evidence provenance, retrieval and durable commits."], [
      ["一个人一个账号", "One person, one account", "ChatGPT、Codex、设备、操作系统都只是入口和来源。", "ChatGPT, Codex, devices and operating systems are only entry points and provenance."],
      ["不偷偷调用模型", "No hidden model calls", "语义上的总结由你连接的 AI 来做；服务端不会在后台悄悄调用你的模型订阅。", "Semantic synthesis is done by the AI you connect; the server never silently calls a model subscription in the background."],
      ["数据在哪", "Where data lives", "Memory Core 只监听本机回环地址；Server 版只通过认证代理对外开放 MCP。", "Memory Core listens on loopback only; Server Edition exposes MCP only through an authenticated proxy."]
    ], { href: r("/docs/privacy"), zh: "隐私与数据边界", en: "Privacy & data boundaries" }),
    l1: filterPanel(1), l2: filterPanel(2), l3: filterPanel(3), l4: filterPanel(4),
    skill: simplePanel(["旁路", "Side plane"], ["Skill · 可复用的做法", "Skill · reusable procedures"], ["Skill 不是第五层记忆，而是一条独立的能力平面：一个做法可以被别的项目显式复用，但不会把那个项目的业务记忆一起带过去。", "Skill is not a fifth memory layer but a separate capability plane: a procedure can be reused explicitly in another project without carrying that project's business memory along."], [
      ["存什么", "What", "可执行的步骤、检查清单、命令套路", "Executable steps, checklists, command recipes"],
      ["范围", "Scope", "项目级或账号级", "Project or account"]
    ], { href: r("/docs/workflows"), zh: "日常工作流", en: "Everyday workflows" }),
    scope: retrievePanel(1), rank: retrievePanel(2), capsule: retrievePanel(3),
    core: simplePanel(["存储", "Storage"], ["Memory Core · 来自开源 Memmy", "Memory Core · from open-source Memmy"], ["各层记忆都存放在 Memory Core 里。它源自 MemTensor 的开源项目 Memmy Agent，作为 LITSAN 运行时的一部分继续维护。", "All memory layers are stored in Memory Core. It comes from MemTensor's open-source Memmy Agent and is maintained as part of the LITSAN runtime."], [
      ["上游", "Upstream", `<a href="${MEMMY}">MemTensor/memmy-agent</a>（起点为 v1.1.4）`, `<a href="${MEMMY}">MemTensor/memmy-agent</a> (based on v1.1.4)`],
      ["LITSAN 增加的", "What LITSAN adds", "账号与项目隔离、MCP 网关、隐私默认值、Local / Server 部署", "Account and project isolation, the MCP gateway, privacy defaults, Local / Server packaging"],
      ["监听", "Listens on", "本机 18960 端口（回环）；AI 客户端从不直连它", "Port 18960 on loopback; AI clients never connect to it directly"]
    ], { href: `${GITHUB}/blob/main/docs/maintainers/upstream.md`, zh: "上游署名说明", en: "Upstream attribution" })
  };
  return Object.entries(panels).map(([id, html]) => `<section class="d-detail" data-detail="${id}"${id === "intro" ? "" : " hidden"}>${html}</section>`).join("");
}

function landingDiagram(): string {
  return `<div class="d-wrap"><div class="d-diagram" role="group" aria-label="LITSAN structure">
  <div class="d-row d-clients"><span class="d-cap">${t("AI 客户端 · 通过 MCP 连接", "AI clients · connect over MCP")}</span>${node("clients", "n-client", "Claude Code", "", 'data-client="claude"')}${node("clients", "n-client", "Codex", "", 'data-client="codex"')}${node("clients", "n-client", "ChatGPT", "", 'data-client="chatgpt"')}</div>
  <svg class="d-wire d-wire-in" viewBox="0 0 600 48" preserveAspectRatio="none" aria-hidden="true"><path d="M100 0 C100 28 300 20 300 48"/><path d="M300 0 L300 48"/><path d="M500 0 C500 28 300 20 300 48"/></svg>
  ${node("gateway", "n-gateway", t("LITSAN 网关", "LITSAN gateway"), t("你自己的电脑或服务器 · 身份 · 项目边界 · 来源", "Your own computer or server · identity · project scope · provenance"))}
  <svg class="d-wire d-wire-out" viewBox="0 0 600 40" preserveAspectRatio="none" aria-hidden="true"><path class="w-filter" d="M300 0 C300 22 150 18 150 40"/><path class="w-retrieve" d="M300 0 C300 22 450 18 450 40"/></svg>
  <div class="d-lanes">
    <div class="d-lane lane-filter"><div class="d-lane-head"><b>${t("写入 · 筛选", "Write · Filter")}</b><small>${t("留下什么", "what to keep")}</small></div>
      ${node("l1", "n-layer", t("L1 原始证据", "L1 Source evidence"), t("原话 + 来源，全部保留", "Raw turns + provenance, all kept"))}<span class="d-down" aria-hidden="true"></span>
      ${node("l2", "n-layer", t("L2 项目时间线", "L2 Project chronology"), t("改变项目状态的事", "What changed the project"))}<span class="d-down" aria-hidden="true"></span>
      ${node("l3", "n-layer", t("L3 规则与当前事实", "L3 Rules & current truth"), t("长期有效的部分", "What stays true"))}<span class="d-down" aria-hidden="true"></span>
      ${node("l4", "n-layer", t("L4 跨项目画像", "L4 Cross-project profile"), t("多个项目都成立的特点", "Traits seen across projects"))}
      ${node("skill", "n-skill", t("Skill 可复用做法", "Skill reusable procedures"), t("独立平面，不是第五层", "Separate plane, not a fifth layer"))}
    </div>
    <div class="d-lane lane-retrieve"><div class="d-lane-head"><b>${t("读取 · 取回", "Read · Retrieve")}</b><small>${t("取回什么", "what to fetch")}</small></div>
      ${node("scope", "n-step", t("① 先定账号与项目", "① Resolve account & project"), t("别的项目不进候选", "Other projects never qualify"))}<span class="d-down" aria-hidden="true"></span>
      ${node("rank", "n-step", t("② 在合法候选里排序", "② Rank legal candidates"), t("本项目 L1–L3 + 账号 L4", "This project's L1–L3 + account L4"))}<span class="d-down" aria-hidden="true"></span>
      ${node("capsule", "n-step", t("③ 按预算打包", "③ Pack within a budget"), t("得到一份上下文胶囊", "Produces one context capsule"))}<p class="d-return">${t("↑ 胶囊返回给发起请求的那个 AI", "↑ The capsule goes back to the AI that asked")}</p>
    </div>
  </div>
  ${node("core", "n-core", t("Memory Core · 来自开源 Memmy", "Memory Core · from open-source Memmy"), t("存放以上各层 · 只监听本机回环", "Stores every layer · loopback only"))}
</div><aside id="d-panel" class="d-panel" aria-live="polite"><button type="button" class="d-back" data-back hidden>${t("↑ 回到结构图", "↑ Back to the diagram")}</button>LANDING_PANELS</aside></div>`;
}

export function renderLanding(basePath = "/memhub"): string {
  const r = (p: string) => esc(webPath(basePath, p));
  const install = `<section class="l-section" id="install"><div class="l-section-head"><h2>${t("几分钟装好，从真实工作开始积累", "Install in minutes, then let memory form from real work")}</h2><p>${t("Local 版：一台电脑，全部在本机。Server 版：多台设备或 ChatGPT 共用一个账号。都支持 Linux 和 Windows。", "Local Edition: one computer, everything on it. Server Edition: several devices or ChatGPT share one account. Both run on Linux and Windows.")}</p></div><div class="i-box"><div class="i-tabs" role="tablist" aria-label="Edition"><button type="button" role="tab" class="i-tab is-on" data-install="local" aria-selected="true">Local · Linux</button><button type="button" role="tab" class="i-tab" data-install="local-win" aria-selected="false">Local · Windows</button><button type="button" role="tab" class="i-tab" data-install="server" aria-selected="false">Server · Linux</button></div><div class="code-block" data-install-body="local"><pre><code>git clone https://github.com/PhSanqi/LITSAN.git
cd LITSAN
bash editions/local/linux/install.sh</code></pre><button type="button" class="copy-btn">${t("复制", "Copy")}</button></div><div class="code-block" data-install-body="local-win" hidden><pre><code>git clone https://github.com/PhSanqi/LITSAN.git
cd LITSAN
powershell -ExecutionPolicy Bypass -File .\\editions\\local\\windows\\install.ps1</code></pre><button type="button" class="copy-btn">${t("复制", "Copy")}</button></div><div class="code-block" data-install-body="server" hidden><pre><code>git clone https://github.com/PhSanqi/LITSAN.git
cd LITSAN
LITSAN_PUBLIC_HOST=memory.example.com bash editions/server/linux/install.sh</code></pre><button type="button" class="copy-btn">${t("复制", "Copy")}</button></div><p class="i-after">${t("装好以后：把 AI 客户端的 MCP 地址指向 <code>http://127.0.0.1:3001/mcp</code>（Server 版用你的认证地址），在一个项目里正常工作，然后开一个新会话验证它能接上。", "Then point your AI client's MCP address at <code>http://127.0.0.1:3001/mcp</code> (or your authenticated Server address), work normally in one project, and open a new session to check it picks up.")} <a href="${r("/docs")}">${t("完整步骤 →", "Full walkthrough →")}</a></p></div></section>`;
  const why = `<section class="l-section"><div class="l-section-head"><h2>${t("为什么这样设计", "Why it is built this way")}</h2></div><div class="w-grid">
    <a class="w-card" href="${r("/docs/workflows")}"><span class="w-ico" aria-hidden="true">⇄</span><b>${t("多个 AI 共用", "Shared by several AIs")}</b><p>${t("Claude Code、Codex、ChatGPT 读写同一份项目记忆，不必在每个工具里重讲背景。", "Claude Code, Codex and ChatGPT read and write the same project memory, so you stop re-explaining context in every tool.")}</p><i>${t("工作流", "Workflows")} →</i></a>
    <a class="w-card" href="${r("/docs")}"><span class="w-ico" aria-hidden="true">↻</span><b>${t("跨会话接着做", "Continue across sessions")}</b><p>${t("新会话先拿到项目规则、时间线和最新进展，从上次停下的地方继续。", "A new session starts with the project's rules, timeline and latest progress, and continues where the last one stopped.")}</p><i>${t("快速开始", "Getting started")} →</i></a>
    <a class="w-card" href="${r("/docs/privacy")}"><span class="w-ico" aria-hidden="true">⌂</span><b>${t("自托管，归你所有", "Self-hosted, owned by you")}</b><p>${t("运行在你自己的电脑或服务器上。这个网站只是说明书，不托管任何人的记忆。", "Runs on your own computer or server. This website is documentation only; it hosts nobody's memory.")}</p><i>${t("隐私边界", "Privacy")} →</i></a>
    <a class="w-card" href="${r("/docs/workflows")}"><span class="w-ico" aria-hidden="true">⌕</span><b>${t("结论能追到原话", "Conclusions trace back")}</b><p>${t("每条长期记忆都能沿着时间线追回 L1 原话，而不是一段看不出来源的摘要。", "Every lasting memory can be traced through the timeline back to the L1 turns, instead of an opaque summary.")}</p><i>${t("追溯证据", "Tracing evidence")} →</i></a>
  </div></section>`;
  const credit = `<section class="l-section l-credit"><div><b>${t("站在开源的肩膀上", "Built on open source")}</b><p>${t(`LITSAN 的 Memory Core 来自 MemTensor 的开源项目 <a href="${MEMMY}">Memmy Agent</a>（起点 v1.1.4），上游的版权与许可声明完整保留。LITSAN 在此之上增加了账号与项目隔离、MCP 网关、隐私默认值和 Local / Server 部署。LITSAN 本身以 MIT 许可开源。`, `LITSAN's Memory Core comes from MemTensor's open-source <a href="${MEMMY}">Memmy Agent</a> (based on v1.1.4), with upstream copyright and licence notices kept intact. LITSAN adds account and project isolation, the MCP gateway, privacy defaults and Local / Server packaging. LITSAN itself is MIT licensed.`)}</p></div><a class="s-btn" href="${GITHUB}">${t("在 GitHub 查看源码", "View source on GitHub")}</a></section>`;
  const body = `<body class="s-body">${siteHeader(basePath, "home")}<main id="main-content">
  <section class="l-hero"><div class="l-hero-copy"><span class="l-eyebrow">${t("开源 · 自托管 · MCP", "Open source · self-hosted · MCP")}</span><h1>${t("一份项目记忆，<br>多个 AI 接着做。", "One project memory.<br>Every AI picks up where the last left off.")}</h1><p>${t("Claude Code、Codex、ChatGPT 连到你自己运行的 LITSAN。它决定哪些内容值得长期留下（<b>筛选</b>），也决定每次开工时该取回哪些（<b>取回</b>）——按项目分开，在预算之内。", "Claude Code, Codex and ChatGPT connect to a LITSAN you run yourself. It decides what is worth keeping (<b>filtering</b>) and what to bring back when work resumes (<b>retrieval</b>) — per project, within a budget.")}</p><div class="l-cta"><a class="s-btn s-btn-primary" href="${r("/docs/install")}">${t("安装 LITSAN", "Install LITSAN")}</a><a class="s-btn" href="#how">${t("看它怎么工作 ↓", "See how it works ↓")}</a></div></div></section>
  <section class="l-section l-how" id="how"><div class="l-section-head"><h2>${t("它怎么工作", "How it works")}</h2><p>${t("一张图看全貌。点任意一块，说明面板会告诉你它做什么，并配一个虚构的小例子。", "The whole picture in one diagram. Click any part and the panel explains what it does, with a small fictional example.")}</p></div>${landingDiagram().replace("LANDING_PANELS", landingPanels(basePath))}</section>
  ${why}${install}${credit}
</main>${siteFooter(basePath)}<script>${siteScript()}${landingScript()}</script></body></html>`;
  return siteHead("LITSAN — one project memory for every AI", "LITSAN is self-hosted project memory shared by Claude Code, Codex and ChatGPT: it filters what to keep and retrieves what each session needs, per project and within a budget.") + body;
}

// ---------------------------------------------------------------------------
// Docs
// ---------------------------------------------------------------------------

const WEB_DOC_ORDER = ["getting-started", "install", "workflows", "privacy", "troubleshooting"] as const;
type WebDocSlug = typeof WEB_DOC_ORDER[number];
const WEB_DOC_GROUPS: Array<{ zh: string; en: string; pages: WebDocSlug[] }> = [
  { zh: "开始", en: "Start", pages: ["getting-started", "install"] },
  { zh: "使用", en: "Use", pages: ["workflows"] },
  { zh: "运维", en: "Operate", pages: ["privacy", "troubleshooting"] }
];
const WEB_DOC_META: Record<WebDocSlug, { zh: string; en: string; navZh: string; navEn: string; leadZh: string; leadEn: string; goalZh: string; goalEn: string; eta: string }> = {
  "getting-started": { zh: "从安装到第一次连续记忆", en: "From install to your first continuous memory", navZh: "快速开始", navEn: "Getting started", leadZh: "完成一次真实的安装、连接、捕获、切换会话与连续性验证。", leadEn: "Complete one real install, connection, capture, session switch, and continuity verification.", goalZh: "在新会话中不重复全部背景，也能继续一个具体项目。", goalEn: "Continue one project in a fresh session without restating the full background.", eta: "20–35 min" },
  install: { zh: "安装与部署", en: "Installation & deployment", navZh: "安装与部署", navEn: "Install & deploy", leadZh: "覆盖 Local / Server × Linux / Windows，并明确公网认证、备份和升级验证。", leadEn: "Local / Server × Linux / Windows with explicit ingress, backup, and upgrade verification.", goalZh: "服务、端口、认证入口和恢复证据全部经过验证。", goalEn: "Verify services, ports, authenticated ingress, and recovery evidence.", eta: "30–60 min" },
  workflows: { zh: "日常工作流", en: "Everyday workflows", navZh: "日常工作流", navEn: "Everyday workflows", leadZh: "用 Scope、TODO、continuity、L1–L4 与 Skill 把长期记忆变成每天可用的恢复能力。", leadEn: "Use scope, TODOs, continuity, L1–L4, and Skills as a practical recovery workflow.", goalZh: "能正确继续、切换、追溯和结束项目，而不发生跨项目污染。", goalEn: "Continue, switch, trace, and close projects without cross-project contamination.", eta: "15–25 min" },
  privacy: { zh: "隐私与数据边界", en: "Privacy & data boundaries", navZh: "隐私与数据边界", navEn: "Privacy & boundaries", leadZh: "区分存储、网络、模型、身份、项目与设备边界，并给出实际验证方法。", leadEn: "Separate storage, network, model, identity, project, and device boundaries and verify them in practice.", goalZh: "明确谁能看到什么、数据会去哪里、哪些边界必须保持私有。", goalEn: "Know who can see what, where data goes, and which boundaries must stay private.", eta: "15–20 min" },
  troubleshooting: { zh: "排错与恢复", en: "Troubleshooting & recovery", navZh: "排错与恢复", navEn: "Troubleshooting", leadZh: "按确定性链路定位入口、身份、项目、L1、Processing、Memory Core 与 UI 问题。", leadEn: "Diagnose transport, identity, project scope, L1, Processing, Memory Core, and UI failures layer by layer.", goalZh: "在不扩大影响范围的前提下定位根因、修复并复验。", goalEn: "Find the root cause, fix it, and re-verify without widening the blast radius.", eta: "Varies" }
};

function webDocSource(slug: WebDocSlug, lang: "zh" | "en"): string {
  return readFileSync(fileURLToPath(new URL(`../docs/site/${slug}.${lang}.md`, import.meta.url)), "utf8");
}
function chineseCharacterCount(value: string): number {
  return (value.match(/[㐀-鿿]/g) ?? []).length;
}
/** Content contract for the Chinese docs (unchanged from the previous site). */
function validateWebDocChinese(slug: WebDocSlug, source: string): number {
  const count = chineseCharacterCount(source);
  const requirements: Array<[string, RegExp]> = [
    ["preconditions", /前置条件|安装前|适用场景/i],
    ["steps-or-examples", /步骤|第一步|工作流|示例|```/i],
    ["verification", /验证|成功/i],
    ["failure-diagnosis", /失败|故障|异常/i],
    ["recovery", /恢复|回滚/i],
    ["platform-differences", /平台差异|Linux|Windows/i],
    ["faq", /## FAQ/i]
  ];
  const missing = requirements.filter(([, pattern]) => !pattern.test(source)).map(([name]) => name);
  if (count < 3000 || missing.length) {
    throw new Error(`web docs ${slug} failed content contract: chineseChars=${count}; missing=${missing.join(",") || "none"}`);
  }
  return count;
}
function docsInline(value: string): string {
  return esc(value)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}
/** Display title for an H2: drop hand-written step numbers so every page reads the same way. */
function cleanHeading(title: string): string {
  return title
    .replace(/^第[一二三四五六七八九十]+步[：:]\s*/, "")
    .replace(/^工作流[一二三四五六七八九十]+[：:]\s*/, "")
    .trim();
}
const TAIL_SECTIONS = /^(FAQ|相关页面|Related pages)$/i;

type DocSection = { id: string; title: string; faq: boolean; blocks: string[]; qa: Array<{ q: string; body: string[] }> };

function renderDocsMarkdown(markdown: string, idPrefix: string): { html: string; toc: Array<{ id: string; title: string }> } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const intro: string[] = [];
  const sections: DocSection[] = [];
  let paragraph: string[] = [];
  let list: { type: "ul" | "ol"; items: string[] } | null = null;
  let fence: { lang: string; lines: string[] } | null = null;
  let count = 0;
  const sink = (): string[] => {
    const s = sections[sections.length - 1];
    if (!s) return intro;
    if (s.faq && s.qa.length) return s.qa[s.qa.length - 1]!.body;
    return s.blocks;
  };
  const flushParagraph = () => {
    const text = paragraph.join(" ").trim();
    if (text) sink().push(`<p>${docsInline(text)}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    sink().push(`<${list.type}>${list.items.map((item) => `<li>${docsInline(item)}</li>`).join("")}</${list.type}>`);
    list = null;
  };
  const code = (lang: string, body: string) => `<div class="code-block"><div class="code-head"><span class="ch-lang">${esc(lang || "text")}</span><button type="button" class="copy-btn">${t("复制", "Copy")}</button></div><pre><code>${esc(body)}</code></pre></div>`;
  for (const raw of lines) {
    if (fence) {
      if (/^```/.test(raw.trim())) { sink().push(code(fence.lang, fence.lines.join("\n"))); fence = null; }
      else fence.lines.push(raw);
      continue;
    }
    const fenceMatch = raw.trim().match(/^```([^\s]*)/);
    if (fenceMatch) { flushParagraph(); flushList(); fence = { lang: fenceMatch[1] || "text", lines: [] }; continue; }
    if (/^#\s+/.test(raw)) { flushParagraph(); flushList(); continue; }
    const heading = raw.match(/^(##|###)\s+(.+)$/);
    if (heading) {
      flushParagraph(); flushList(); count += 1;
      const title = heading[2]!.trim();
      if (heading[1] === "##") {
        sections.push({ id: `${idPrefix}-${count}`, title: cleanHeading(title), faq: /^FAQ$/i.test(title), blocks: [], qa: [] });
      } else {
        const s = sections[sections.length - 1];
        if (s?.faq) s.qa.push({ q: title, body: [] });
        else sink().push(`<h3 id="${idPrefix}-${count}">${docsInline(title)}</h3>`);
      }
      continue;
    }
    const bullet = raw.match(/^\s*-\s+(.+)$/);
    if (bullet) {
      flushParagraph();
      if (list?.type !== "ul") { flushList(); list = { type: "ul", items: [] }; }
      list.items.push(bullet[1]!);
      continue;
    }
    const ordered = raw.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ordered) {
      flushParagraph();
      if (list?.type !== "ol") { flushList(); list = { type: "ol", items: [] }; }
      list.items.push(ordered[1]!);
      continue;
    }
    if (!raw.trim()) { flushParagraph(); flushList(); continue; }
    paragraph.push(raw.trim());
  }
  flushParagraph(); flushList();
  if (fence) sink().push(code(fence.lang, fence.lines.join("\n")));
  // Reference material (FAQ, related pages) reads best at the end of the page.
  const ordered = [...sections.filter((s) => !TAIL_SECTIONS.test(s.title)), ...sections.filter((s) => TAIL_SECTIONS.test(s.title))];
  const html = ordered.map((s, i) => {
    const num = String(i + 1).padStart(2, "0");
    const content = s.faq
      ? s.blocks.join("") + s.qa.map((qa) => `<details class="faq"><summary>${docsInline(qa.q)}</summary>${qa.body.join("")}</details>`).join("")
      : s.blocks.join("");
    return `<section class="doc-section" aria-labelledby="${s.id}"><h2 id="${s.id}"><span class="doc-num">${num}</span>${docsInline(s.title)}<a class="doc-anchor" href="#${s.id}" aria-label="Link to this section">#</a></h2>${content}</section>`;
  }).join("");
  return { html: (intro.length ? `<div class="doc-intro">${intro.join("")}</div>` : "") + html, toc: ordered.map((s) => ({ id: s.id, title: s.title })) };
}

export function renderDocs(pathname: string, basePath = "/memhub"): string {
  const requested = pathname.replace(/^\/memhub\/docs\/?/, "").replace(/\/$/, "") || "getting-started";
  const slug = (WEB_DOC_ORDER.includes(requested as WebDocSlug) ? requested : "getting-started") as WebDocSlug;
  const meta = WEB_DOC_META[slug];
  const zhSource = webDocSource(slug, "zh");
  const enSource = webDocSource(slug, "en");
  validateWebDocChinese(slug, zhSource);
  const zh = renderDocsMarkdown(zhSource, `zh-${slug}`);
  const en = renderDocsMarkdown(enSource, `en-${slug}`);
  const index = WEB_DOC_ORDER.indexOf(slug);
  const previous = index > 0 ? WEB_DOC_ORDER[index - 1] : null;
  const next = index < WEB_DOC_ORDER.length - 1 ? WEB_DOC_ORDER[index + 1] : null;
  const route = (id: WebDocSlug) => esc(webPath(basePath, `/docs${id === "getting-started" ? "" : `/${id}`}`));
  const group = WEB_DOC_GROUPS.find((g) => g.pages.includes(slug))!;
  const tocLinks = (items: Array<{ id: string; title: string }>, cls: string) => items.map((item, i) => `<a class="${cls}" href="#${esc(item.id)}"><span class="doc-num">${String(i + 1).padStart(2, "0")}</span>${docsInline(item.title)}</a>`).join("");
  const sidebar = WEB_DOC_GROUPS.map((g) => `<div class="ds-group"><div class="ds-group-title">${t(g.zh, g.en)}</div>${g.pages.map((id) => {
    const m = WEB_DOC_META[id];
    const current = id === slug;
    return `<a class="ds-page${current ? " is-active" : ""}" href="${route(id)}"${current ? ' aria-current="page"' : ""}>${t(m.navZh, m.navEn)}</a>${current ? `<div class="ds-sub">${tb(tocLinks(zh.toc, "ds-sec"), tocLinks(en.toc, "ds-sec"))}</div>` : ""}`;
  }).join("")}</div>`).join("");
  const pager = (id: WebDocSlug | null | undefined, dir: "prev" | "next") => id ? `<a class="dp-${dir}" href="${route(id)}"><span class="dp-k">${dir === "prev" ? t("← 上一页", "← Previous") : t("下一页 →", "Next →")}</span><b>${t(WEB_DOC_META[id].navZh, WEB_DOC_META[id].navEn)}</b></a>` : "<span></span>";
  const body = `<body class="s-body s-docs">${siteHeader(basePath, "docs")}<div class="d-layout">
  <aside class="ds-sidebar" aria-label="Documentation"><details class="ds-mobile" id="ds-mobile"><summary>${t("文档目录", "Docs menu")}<span class="dsm-cur">${t(meta.navZh, meta.navEn)}</span></summary><nav class="ds-nav">${sidebar}</nav></details><nav class="ds-nav ds-desktop">${sidebar}<a class="ds-back" href="${esc(webPath(basePath, ""))}">${t("← 产品首页", "← Product home")}</a></nav></aside>
  <main id="main-content" class="dc-main"><article class="dc-article"><div class="dc-crumb"><a href="${route("getting-started")}">${t("文档", "Docs")}</a><span aria-hidden="true">/</span>${t(group.zh, group.en)}</div><h1>${t(esc(meta.zh), esc(meta.en))}</h1><p class="dc-lead">${t(esc(meta.leadZh), esc(meta.leadEn))}</p><div class="dc-meta"><div><span class="dm-k">${t("完成目标", "Outcome")}</span><b>${t(esc(meta.goalZh), esc(meta.goalEn))}</b></div><div><span class="dm-k">${t("预计时间", "Estimated time")}</span><b>${esc(meta.eta)}</b></div></div>
  <div data-lang-block="zh"><div class="dc-body">${zh.html}</div></div><div data-lang-block="en" hidden><div class="dc-body">${en.html}</div></div>
  <nav class="dc-pager" aria-label="Pagination">${pager(previous, "prev")}${pager(next, "next")}</nav></article>
  <aside class="dc-rail" aria-label="On this page"><div class="dc-rail-title">${t("本页目录", "On this page")}</div>${tb(tocLinks(zh.toc, "dr-link"), tocLinks(en.toc, "dr-link"), "nav")}<a class="dr-top" href="#main-content">${t("↑ 回到顶部", "↑ Back to top")}</a></aside></main>
</div>${siteFooter(basePath)}<script>${siteScript()}${docsScript()}</script></body></html>`;
  return siteHead(`LITSAN Docs — ${meta.en}`, "Learn to install, connect, use, protect, and troubleshoot your own self-hosted LITSAN memory instance.") + body;
}

// ---------------------------------------------------------------------------
// Scripts (inline; the gateway pins each <script> by hash in the CSP)
// ---------------------------------------------------------------------------

function siteScript(): string {
  return `
const root=document.documentElement;
let uiLang='zh',uiTheme='light';
try{uiLang=localStorage.memhubLang||((navigator.language||'').toLowerCase().startsWith('zh')?'zh':'en');uiTheme=localStorage.memhubTheme||'light'}catch(e){}
function store(k,v){try{localStorage[k]=v}catch(e){}}
function applyUi(){
  root.lang=uiLang==='zh'?'zh-CN':'en';root.dataset.theme=uiTheme;
  const m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute('content',uiTheme==='dark'?'#1d1b18':'#f7f4ee');
  document.querySelectorAll('[data-lang-block]').forEach(n=>{n.hidden=n.dataset.langBlock!==uiLang});
  const tbn=document.getElementById('theme-toggle');if(tbn){tbn.textContent=uiTheme==='dark'?(uiLang==='zh'?'亮色':'Light'):(uiLang==='zh'?'暗色':'Dark');tbn.setAttribute('aria-pressed',String(uiTheme==='dark'))}
  const lb=document.getElementById('lang-toggle');if(lb){lb.textContent=uiLang==='zh'?'EN':'中文';lb.setAttribute('aria-label',uiLang==='zh'?'Switch to English':'切换到中文')}
  document.dispatchEvent(new Event('site:ui'));
}
document.getElementById('lang-toggle')?.addEventListener('click',()=>{uiLang=uiLang==='zh'?'en':'zh';store('memhubLang',uiLang);applyUi()});
document.getElementById('theme-toggle')?.addEventListener('click',()=>{uiTheme=uiTheme==='dark'?'light':'dark';store('memhubTheme',uiTheme);applyUi()});
const mt=document.getElementById('mobile-menu-toggle'),mm=document.getElementById('s-mobile-menu');
if(mt&&mm)mt.addEventListener('click',()=>{const open=mm.hidden;mm.hidden=!open;mt.setAttribute('aria-expanded',String(open));mt.textContent=open?'×':'☰'});
document.addEventListener('click',e=>{const b=e.target.closest('.copy-btn');if(!b)return;const code=b.closest('.code-block')?.querySelector('code');if(!code)return;
  const done=()=>{b.classList.add('is-done');setTimeout(()=>b.classList.remove('is-done'),1400)};
  if(navigator.clipboard)navigator.clipboard.writeText(code.textContent||'').then(done,()=>{});});
applyUi();
`;
}

function landingScript(): string {
  return `
const panel=document.getElementById('d-panel'),diagram=document.querySelector('.d-diagram');
let activeNode='intro',activeClient='claude';
function lane(id){return ['l1','l2','l3','l4','skill'].includes(id)?'filter':['scope','rank','capsule'].includes(id)?'retrieve':id==='clients'?'in':''}
function selectNode(id,opts){
  if(!panel||!panel.querySelector('[data-detail="'+id+'"]'))return;activeNode=id;
  panel.querySelectorAll('.d-detail').forEach(d=>{d.hidden=d.dataset.detail!==id});
  document.querySelectorAll('.d-diagram .d-node').forEach(n=>{const on=n.dataset.node===id&&(id!=='clients'||n.dataset.client===activeClient);n.classList.toggle('is-on',on);n.setAttribute('aria-pressed',String(on))});
  if(diagram)diagram.dataset.lane=lane(id);
  panel.classList.remove('is-flash');void panel.offsetWidth;panel.classList.add('is-flash');
  const back=panel.querySelector('[data-back]');if(back)back.hidden=id==='intro';
  if(id==='clients')selectClient(activeClient);
  if(['scope','rank','capsule'].includes(id))updateRetrieve();
  if(opts&&opts.fromDiagram&&matchMedia('(max-width: 960px)').matches){const r=panel.getBoundingClientRect();if(r.top>innerHeight-120||r.top<0)panel.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'})}
}
function selectClient(c){activeClient=c;document.querySelectorAll('.c-tab').forEach(b=>{const on=b.dataset.client===c;b.classList.toggle('is-on',on);b.setAttribute('aria-selected',String(on))});document.querySelectorAll('[data-client-body]').forEach(p=>{p.hidden=p.dataset.clientBody!==c});
  document.querySelectorAll('.d-diagram .n-client').forEach(n=>{const on=activeNode==='clients'&&n.dataset.client===c;n.classList.toggle('is-on',on);n.setAttribute('aria-pressed',String(on))})}
document.addEventListener('click',e=>{
  if(e.target.closest('[data-back]')){diagram?.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'});return}
  const n=e.target.closest('[data-node]');if(n){if(n.dataset.client)activeClient=n.dataset.client;selectNode(n.dataset.node,{fromDiagram:!!n.closest('.d-diagram')});return}
  const c=e.target.closest('.c-tab');if(c){selectClient(c.dataset.client);return}
  const it=e.target.closest('.i-tab');if(it){document.querySelectorAll('.i-tab').forEach(b=>{const on=b===it;b.classList.toggle('is-on',on);b.setAttribute('aria-selected',String(on))});document.querySelectorAll('[data-install-body]').forEach(p=>{p.hidden=p.dataset.installBody!==it.dataset.install})}
});
const enc=new TextEncoder();
function visibleText(el){const b=el.querySelector('[data-lang-block="'+uiLang+'"]');return (b||el).textContent.trim()}
function updateRetrieve(){
  const demo=document.querySelector('.d-detail:not([hidden]) [data-retrieve-demo]');if(!demo)return;
  const project=(demo.querySelector('input[type=radio]:checked')||{}).value||'atlas';
  const budget=Number(demo.querySelector('[data-r-budget]').value);
  demo.querySelector('[data-r-budget-out]').textContent=String(budget);
  let used=0,kept=0,dropped=0,excluded=0;
  demo.querySelectorAll('.r-item').forEach(li=>{
    const bytes=enc.encode(visibleText(li.querySelector('.r-text'))).length;
    li.querySelector('.r-bytes').textContent=bytes+' B';
    const legal=li.dataset.project===project||li.dataset.project==='account';
    let state,why;
    if(!legal){state='excluded';why=uiLang==='zh'?'别的项目，不是候选':'other project, never a candidate';excluded++}
    else if(used+bytes<=budget){state='kept';used+=bytes;kept++;why=uiLang==='zh'?'放入胶囊':'in the capsule'}
    else{state='dropped';dropped++;why=uiLang==='zh'?'超出预算，结果里注明':'over budget, reported'}
    li.dataset.state=state;li.querySelector('.r-why').textContent=why;
  });
  // Legal items first, excluded last, so the capsule reads top-down.
  const list=demo.querySelector('.r-list');[...list.children].sort((a,b)=>((a.dataset.state==='excluded')-(b.dataset.state==='excluded'))||(a.dataset.rank-b.dataset.rank)).forEach(li=>list.appendChild(li));
  demo.querySelector('[data-r-meter]').style.width=Math.min(100,Math.round(used/budget*100))+'%';
  demo.querySelector('[data-r-summary]').textContent=uiLang==='zh'?('已用 '+used+' / '+budget+' 字节 · 放入 '+kept+' 条 · 超预算 '+dropped+' 条 · 排除 '+excluded+' 条（别的项目）'):('Used '+used+' / '+budget+' bytes · '+kept+' in · '+dropped+' over budget · '+excluded+' excluded (other project)');
}
document.addEventListener('input',e=>{if(e.target.closest('[data-retrieve-demo]')){document.querySelectorAll('[data-retrieve-demo]').forEach(d=>{if(d!==e.target.closest('[data-retrieve-demo]')){const src=e.target.closest('[data-retrieve-demo]');d.querySelector('[data-r-budget]').value=src.querySelector('[data-r-budget]').value;const p=(src.querySelector('input[type=radio]:checked')||{}).value;d.querySelectorAll('input[type=radio]').forEach(i=>{i.checked=i.value===p})}});updateRetrieve()}});
document.addEventListener('site:ui',updateRetrieve);
`;
}

function docsScript(): string {
  return `
function docsSpy(){
  const body=document.querySelector('[data-lang-block]:not([hidden]) > .dc-body');if(!body)return;
  const heads=[...body.querySelectorAll('.doc-section > h2')];let active=heads[0]?.id||'';
  for(const h of heads){if(h.getBoundingClientRect().top<=120)active=h.id;else break}
  document.querySelectorAll('.dr-link,.ds-sec').forEach(a=>{if(a.getAttribute('href')==='#'+active)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current')});
}
let spyQueued=false;addEventListener('scroll',()=>{if(spyQueued)return;spyQueued=true;requestAnimationFrame(()=>{spyQueued=false;docsSpy()})},{passive:true});
addEventListener('resize',docsSpy);document.addEventListener('site:ui',docsSpy);
document.querySelectorAll('.ds-mobile a').forEach(a=>a.addEventListener('click',()=>{const d=document.getElementById('ds-mobile');if(d)d.open=false}));
function openFaqFromHash(){const id=location.hash.slice(1);if(!id)return;const el=document.getElementById(id);const det=el&&el.closest('details');if(det)det.open=true}
addEventListener('hashchange',openFaqFromHash);openFaqFromHash();docsSpy();
`;
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

function siteCss(): string {
  return `
:root{color-scheme:light;--bg:#f7f4ee;--surface:#fffdf9;--sunk:#f1ece3;--ink:#2a2622;--muted:#6d655b;--faint:#9a9186;--line:#e5ddd0;--line-strong:#d4c9b8;
--accent:#2f6f66;--accent-ink:#255c54;--accent-soft:#e2eeea;--filter:#9a6420;--filter-soft:#f7ecda;--filter-line:#e8d3b0;--retrieve:#3e5f86;--retrieve-soft:#e5ecf5;--retrieve-line:#c6d4e6;
--core:#5d5a76;--core-soft:#ebe9f3;--ok:#2f7a4f;--ok-soft:#e4f1e8;--warn:#a05a2c;--warn-soft:#f8e9dd;--off:#8b8377;--off-soft:#efebe4;
--code-bg:#2b2824;--code-ink:#f2ece2;--shadow:0 1px 2px rgba(60,45,25,.06),0 6px 20px rgba(60,45,25,.06);
--sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Noto Sans SC","Microsoft YaHei",Roboto,sans-serif;
--mono:ui-monospace,"SFMono-Regular","JetBrains Mono",Menlo,Consolas,"Liberation Mono",monospace;--r:10px}
:root[data-theme="dark"]{color-scheme:dark;--bg:#1d1b18;--surface:#25221e;--sunk:#2b2823;--ink:#ece6dc;--muted:#b3aa9d;--faint:#8a8276;--line:#3a352e;--line-strong:#4a443b;
--accent:#7fbfb3;--accent-ink:#9fd3c8;--accent-soft:#263a36;--filter:#e0aa63;--filter-soft:#3a2f20;--filter-line:#5a4630;--retrieve:#9bb8dc;--retrieve-soft:#26303d;--retrieve-line:#3d4c60;
--core:#b9b5d6;--core-soft:#2e2c3a;--ok:#86c79e;--ok-soft:#24352a;--warn:#e3a173;--warn-soft:#3a2b20;--off:#8f877b;--off-soft:#2c2925;--code-bg:#151311;--code-ink:#ece6dc;--shadow:0 1px 2px rgba(0,0,0,.3)}
*{box-sizing:border-box}html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{animation:none!important;transition:none!important}}
body.s-body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 var(--sans);text-rendering:optimizeLegibility}
a{color:var(--accent-ink);text-underline-offset:3px}a:hover{color:var(--accent)}
code{font-family:var(--mono);font-size:.88em;background:var(--sunk);border:1px solid var(--line);border-radius:5px;padding:.08em .35em;overflow-wrap:anywhere}
[hidden]{display:none!important}
.skip-link{position:absolute;left:12px;top:-60px;background:var(--ink);color:var(--bg);padding:8px 12px;border-radius:8px;z-index:50}.skip-link:focus{top:10px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}
button{font:inherit;color:inherit}
/* header */
.s-header{position:sticky;top:0;z-index:20;background:var(--bg);border-bottom:1px solid var(--line)}
.s-header-inner{max-width:1240px;margin:0 auto;height:60px;padding:0 24px;display:flex;align-items:center;gap:28px}
.s-brand{display:flex;align-items:center;gap:9px;color:var(--ink);text-decoration:none;font-size:17px;letter-spacing:.02em}.s-brand img{width:28px;height:auto}
.s-nav{display:flex;gap:4px}.s-nav a{color:var(--muted);text-decoration:none;font-size:15px;padding:6px 10px;border-radius:8px}.s-nav a:hover{color:var(--ink);background:var(--sunk)}.s-nav a.is-active{color:var(--ink);background:var(--sunk)}
.s-actions{margin-left:auto;display:flex;align-items:center;gap:8px}
.s-btn{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:7px 15px;border:1px solid var(--line-strong);border-radius:9px;background:var(--surface);color:var(--ink);text-decoration:none;font-size:15px;font-weight:550;cursor:pointer;transition:background .15s,border-color .15s,transform .1s}
.s-btn:hover{border-color:var(--ink);color:var(--ink)}.s-btn:active{transform:translateY(1px)}
.console-entry{display:inline-flex;align-items:center;min-height:38px;padding:7px 15px;border:1px solid var(--line-strong);border-radius:9px;background:var(--surface);color:var(--ink);text-decoration:none;font-size:15px;font-weight:550}.console-entry:hover{border-color:var(--ink);color:var(--ink)}
.s-btn-primary{background:var(--ink);border-color:var(--ink);color:var(--bg)}.s-btn-primary:hover{background:var(--accent-ink);border-color:var(--accent-ink);color:#fff}
.s-toggle{min-width:42px;height:36px;padding:0 10px;border:1px solid var(--line);border-radius:9px;background:transparent;color:var(--muted);font-size:14px;cursor:pointer}.s-toggle:hover{color:var(--ink);border-color:var(--line-strong);background:var(--sunk)}
.s-menu-btn{display:none;font-size:18px}
.s-mobile-menu{display:flex;flex-direction:column;padding:8px 16px 14px;border-top:1px solid var(--line)}.s-mobile-menu a{padding:11px 6px;color:var(--ink);text-decoration:none;border-bottom:1px solid var(--line)}
@media(max-width:860px){.s-nav,.s-hide-sm,.console-entry{display:none}.s-menu-btn{display:inline-block}.s-header-inner{padding:0 16px;gap:12px}}
@media(min-width:861px){.s-mobile-menu{display:none!important}}
@media(max-width:860px){.s-brand{min-height:44px}.s-toggle{min-width:44px;height:44px}.s-mobile-menu a{min-height:44px;display:flex;align-items:center}
.n-client,.p-chips button,.c-tab,.i-tab,.f-step,.r-field label,.d-back,.dc-crumb a,.ds-page,.ds-sec,.ds-back,.s-footer nav a{min-height:44px}
.p-chips button,.c-tab,.i-tab,.f-step,.r-field label,.d-back{display:inline-flex;align-items:center;justify-content:center}.f-step{min-width:52px}
.ds-page,.ds-sec,.ds-back,.s-footer nav a,.dc-crumb a{display:flex;align-items:center}.p-link,.w-card i{display:inline-flex;align-items:center;min-height:44px}
.copy-btn{min-height:44px;min-width:56px}.code-head .copy-btn{min-height:40px}.r-budget input{height:44px}.faq summary{min-height:48px;align-items:center}}
/* footer */
.s-footer{border-top:1px solid var(--line);margin-top:72px}.s-footer-inner{max-width:1240px;margin:0 auto;padding:28px 24px 40px;display:flex;flex-wrap:wrap;gap:12px 28px;align-items:center}
.s-footer p{margin:0;color:var(--muted);font-size:14px;flex:1 1 320px}.s-footer nav{display:flex;flex-wrap:wrap;gap:4px 16px}.s-footer nav a{color:var(--muted);font-size:14px}
@media(max-width:600px){.s-footer-inner{padding:24px 16px 32px}}
/* landing */
.l-hero{max-width:1240px;margin:0 auto;padding:72px 24px 24px}
.l-hero-copy{max-width:780px}.l-eyebrow{display:inline-block;font:600 12px/1 var(--mono);letter-spacing:.08em;color:var(--accent-ink);background:var(--accent-soft);padding:6px 10px;border-radius:999px}
.l-hero h1{font-size:clamp(34px,5.2vw,60px);line-height:1.12;letter-spacing:-.02em;margin:18px 0 18px;font-weight:720}
.l-hero p{font-size:clamp(17px,1.6vw,19px);color:var(--muted);max-width:680px;margin:0}.l-hero p b{color:var(--ink);font-weight:650}
.l-cta{display:flex;flex-wrap:wrap;gap:10px;margin-top:28px}
.l-section{max-width:1240px;margin:0 auto;padding:56px 24px 0}
.l-section-head{max-width:720px;margin-bottom:24px}.l-section-head h2{font-size:clamp(26px,3vw,34px);line-height:1.25;letter-spacing:-.01em;margin:0 0 8px}.l-section-head p{margin:0;color:var(--muted)}
@media(max-width:600px){.l-hero{padding:44px 16px 8px}.l-section{padding:44px 16px 0}}
/* diagram */
.d-wrap{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);gap:24px;align-items:start}
.d-diagram{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:22px 22px 24px;box-shadow:var(--shadow)}
.d-row.d-clients{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;position:relative;padding-top:24px}
.d-cap{position:absolute;top:0;left:0;font:600 11px/1 var(--mono);letter-spacing:.06em;color:var(--faint);text-transform:uppercase}
.d-node{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;text-align:left;padding:11px 14px;border:1px solid var(--line-strong);border-radius:var(--r);background:var(--surface);cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s,transform .1s;position:relative}
.d-node b{font-size:15px;font-weight:650;line-height:1.3}.d-node small{font-size:12.5px;color:var(--muted);line-height:1.35}
.d-node:hover{border-color:var(--ink);box-shadow:0 2px 0 var(--line)}.d-node:active{transform:translateY(1px)}
.d-node::after{content:"›";position:absolute;right:12px;top:50%;transform:translateY(-50%);color:var(--faint);font-size:18px;transition:transform .15s,color .15s}.d-node:hover::after{color:var(--ink);transform:translate(2px,-50%)}
.d-node.is-on{border-color:var(--accent);background:var(--accent-soft);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}.d-node.is-on::after{color:var(--accent)}
.n-client{align-items:center;text-align:center;padding:12px 10px}.n-client::after{display:none}
.n-gateway{align-items:center;text-align:center;padding:14px 16px;border-width:1.5px;border-color:var(--ink)}.n-gateway b{font-size:17px}.n-gateway::after{display:none}
.d-wire{display:block;width:100%;height:40px;overflow:visible}.d-wire-in{height:44px}
.d-wire path{fill:none;stroke:var(--line-strong);stroke-width:1.5;vector-effect:non-scaling-stroke}
.d-diagram[data-lane="in"] .d-wire-in path,.d-diagram[data-lane="filter"] .w-filter,.d-diagram[data-lane="retrieve"] .w-retrieve{stroke:var(--accent);stroke-width:2;stroke-dasharray:6 6;animation:flow 1.1s linear infinite}
@keyframes flow{to{stroke-dashoffset:-12}}
.d-lanes{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}
.d-lane{border-radius:14px;padding:12px;border:1px solid}
.lane-filter{background:var(--filter-soft);border-color:var(--filter-line)}.lane-retrieve{background:var(--retrieve-soft);border-color:var(--retrieve-line)}
.d-lane-head{display:flex;align-items:baseline;gap:8px;margin:0 2px 10px}.d-lane-head b{font-size:14px}.d-lane-head small{font-size:12.5px;color:var(--muted)}
.lane-filter .d-lane-head b{color:var(--filter)}.lane-retrieve .d-lane-head b{color:var(--retrieve)}
.d-down{display:block;width:1.5px;height:14px;margin:0 auto;background:var(--line-strong);position:relative}.d-down::after{content:"";position:absolute;left:50%;bottom:-2px;width:6px;height:6px;border-right:1.5px solid var(--line-strong);border-bottom:1.5px solid var(--line-strong);transform:translateX(-50%) rotate(45deg)}
.d-return{margin:10px 2px 0;font-size:12.5px;color:var(--retrieve)}
.n-skill{margin-top:14px;border-style:dashed;background:transparent}
.n-core{margin-top:14px;align-items:center;text-align:center;background:var(--core-soft);border-color:color-mix(in srgb,var(--core) 45%,var(--line))}.n-core b{color:var(--core)}.n-core::after{display:none}
.d-panel{position:sticky;top:76px;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:22px 24px;box-shadow:var(--shadow);min-height:420px}
.d-panel.is-flash{animation:flash .35s ease-out}@keyframes flash{from{box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 28%,transparent)}}
.d-back{display:none;margin:0 0 12px;border:1px solid var(--line-strong);background:var(--surface);border-radius:8px;padding:6px 12px;font-size:14px;cursor:pointer}.d-back:hover{border-color:var(--ink)}
.p-kicker{font:600 11.5px/1 var(--mono);letter-spacing:.06em;color:var(--faint);text-transform:uppercase;margin-bottom:10px}
.d-detail h3{font-size:22px;line-height:1.3;margin:0 0 8px}.p-lead{margin:0 0 14px;color:var(--muted)}.p-lead b{color:var(--ink)}
.p-facts{margin:0 0 16px;display:grid;gap:8px}.p-facts div{display:grid;grid-template-columns:96px 1fr;gap:12px;padding-top:8px;border-top:1px solid var(--line)}.p-facts dt{font-size:13px;color:var(--faint)}.p-facts dd{margin:0;font-size:14.5px}
.p-link{display:inline-block;margin-top:4px;font-weight:600;font-size:15px}
.p-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}.p-chips button{border:1px solid var(--line-strong);background:var(--surface);border-radius:999px;padding:7px 13px;font-size:14px;cursor:pointer}.p-chips button:hover{border-color:var(--ink);background:var(--sunk)}
.p-example{margin-top:14px;border:1px solid var(--line);border-radius:12px;background:var(--bg);padding:12px 14px}
.p-example-head{font:600 11.5px/1.4 var(--mono);letter-spacing:.04em;color:var(--muted);margin-bottom:8px}
.p-note{font-size:12.5px;color:var(--faint);margin:10px 0 0}
.p-code{margin:0;background:var(--code-bg);color:var(--code-ink);border-radius:9px;padding:12px 14px;font:13px/1.6 var(--mono);overflow:auto}.p-code code{background:none;border:0;padding:0;color:inherit}
/* filter panel */
.f-steps{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.f-step{min-width:48px;height:34px;border:1px solid var(--filter-line);background:var(--surface);color:var(--filter);border-radius:8px;font:600 14px var(--mono);cursor:pointer}.f-step:hover{border-color:var(--filter)}.f-step.is-on{background:var(--filter);color:var(--surface);border-color:var(--filter)}.f-arrow{color:var(--faint)}
.f-list{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.f-list li{display:grid;grid-template-columns:28px 1fr auto;gap:10px;align-items:start;padding:8px 10px;border-radius:9px;background:var(--surface);border:1px solid var(--line);transition:opacity .2s,background .2s}
.f-list li p{margin:0;font-size:14px;line-height:1.45}.f-list li small{display:block;margin-top:3px;font-size:12.5px;color:var(--muted);line-height:1.4}
.f-list li.is-stopped{opacity:.55;background:transparent;border-style:dashed}
.f-n{font:600 12px/1.6 var(--mono);color:var(--faint)}
.f-tag{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}.f-keep{background:var(--ok-soft);color:var(--ok)}.f-stop{background:var(--off-soft);color:var(--off)}
/* retrieve panel */
.r-steps{list-style:none;margin:0 0 4px;padding:0;display:grid;gap:6px}
.r-steps button{display:flex;gap:10px;width:100%;text-align:left;padding:9px 10px;border:1px solid var(--line);border-radius:9px;background:var(--surface);cursor:pointer}.r-steps button:hover{border-color:var(--retrieve)}
.r-steps li.is-on button{border-color:var(--retrieve);background:var(--retrieve-soft)}
.r-steps b{display:block;font-size:14px}.r-steps small{display:block;font-size:12.5px;color:var(--muted);line-height:1.45;margin-top:2px}
.r-num{flex:0 0 22px;height:22px;border-radius:50%;background:var(--retrieve);color:var(--surface);font:600 12px/22px var(--mono);text-align:center;margin-top:1px}
.r-steps li:not(.is-on) small{display:none}
.r-controls{display:grid;gap:10px;margin-bottom:10px}
.r-field{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;font-size:14px}.r-field>span{color:var(--muted);font-size:13px;min-width:72px}
.r-field label{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border:1px solid var(--line-strong);border-radius:999px;background:var(--surface);cursor:pointer}.r-field label:has(input:checked){border-color:var(--retrieve);background:var(--retrieve-soft);color:var(--retrieve)}
.r-field input[type=radio]{accent-color:var(--retrieve);margin:0}
.r-budget{display:grid;grid-template-columns:1fr;gap:4px}.r-budget input{width:100%;accent-color:var(--retrieve);cursor:pointer}.r-budget output{font-family:var(--mono);color:var(--ink)}
.r-meter{height:8px;border-radius:99px;background:var(--sunk);overflow:hidden;border:1px solid var(--line)}.r-meter span{display:block;height:100%;width:0;background:var(--retrieve);transition:width .25s ease}
.r-summary{font-size:13px;color:var(--muted);margin:8px 0}
.r-list{list-style:none;margin:0;padding:0;display:grid;gap:5px}
.r-item{display:grid;grid-template-columns:34px 1fr auto;gap:10px;align-items:start;padding:7px 10px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-size:13.5px;line-height:1.45;transition:opacity .2s,background .2s,border-color .2s}
.r-layer{font:600 12px/1.5 var(--mono);color:var(--retrieve)}
.r-state{display:grid;justify-items:end;gap:1px;font-size:12px;white-space:nowrap}.r-bytes{font-family:var(--mono);color:var(--ink)}.r-why{color:var(--muted)}
.r-item[data-state="kept"]{border-color:var(--retrieve-line);background:var(--retrieve-soft)}
.r-item[data-state="dropped"]{border-style:dashed}.r-item[data-state="dropped"] .r-why{color:var(--warn)}
.r-item[data-state="excluded"]{opacity:.45;background:transparent;border-style:dashed}.r-item[data-state="excluded"] .r-text{text-decoration:line-through;text-decoration-color:var(--faint)}
/* clients panel */
.c-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}.c-tab{border:1px solid var(--line-strong);background:var(--surface);border-radius:8px;padding:6px 12px;font-size:14px;cursor:pointer}.c-tab:hover{border-color:var(--ink)}.c-tab.is-on{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.c-body{margin:0;font-size:14.5px}
@media(max-width:960px){.d-wrap{grid-template-columns:1fr}.d-panel{position:static;min-height:0;scroll-margin-top:72px}.d-diagram{scroll-margin-top:72px}.d-back:not([hidden]){display:inline-block}}
@media(max-width:600px){.d-diagram{padding:16px 12px 16px;border-radius:14px}.d-lanes{grid-template-columns:1fr}.d-row.d-clients{gap:6px}.n-client{padding:10px 4px}.n-client b{font-size:13.5px}.d-panel{padding:18px 16px}.f-list li{grid-template-columns:24px 1fr}.f-list li .f-tag{grid-column:2;justify-self:start}.r-item{grid-template-columns:28px 1fr}.r-state{grid-column:2;justify-items:start;grid-auto-flow:column;gap:8px}.p-facts div{grid-template-columns:1fr;gap:2px}}
/* why + install + credit */
.w-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
.w-card{display:flex;flex-direction:column;gap:6px;padding:18px;border:1px solid var(--line);border-radius:14px;background:var(--surface);color:var(--ink);text-decoration:none;transition:border-color .15s,transform .15s,box-shadow .15s}
.w-card:hover{border-color:var(--line-strong);box-shadow:var(--shadow);transform:translateY(-2px);color:var(--ink)}
.w-ico{width:34px;height:34px;border-radius:9px;background:var(--accent-soft);color:var(--accent-ink);display:grid;place-items:center;font-size:18px}
.w-card b{font-size:16.5px;margin-top:4px}.w-card p{margin:0;color:var(--muted);font-size:14.5px;flex:1}.w-card i{font-style:normal;color:var(--accent-ink);font-size:14px;font-weight:600}
@media(max-width:960px){.w-grid{grid-template-columns:1fr 1fr}}@media(max-width:560px){.w-grid{grid-template-columns:1fr}}
.i-box{border:1px solid var(--line);border-radius:14px;background:var(--surface);padding:16px}
.i-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}.i-tab{border:1px solid var(--line-strong);background:var(--surface);border-radius:8px;padding:6px 12px;font-size:14px;cursor:pointer}.i-tab:hover{border-color:var(--ink)}.i-tab.is-on{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.i-after{margin:12px 0 0;color:var(--muted);font-size:14.5px}
.code-block{position:relative;background:var(--code-bg);color:var(--code-ink);border-radius:10px;overflow:hidden;margin:14px 0}
.code-block pre{margin:0;padding:14px 16px;overflow-x:auto;font:13.5px/1.65 var(--mono)}.code-block code{background:none;border:0;padding:0;color:inherit;font-size:inherit;overflow-wrap:normal}
.i-box .code-block{margin:0}.i-box .code-block pre{padding-right:84px}
.copy-btn{position:absolute;top:8px;right:8px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.06);color:var(--code-ink);border-radius:7px;padding:3px 10px;font-size:12.5px;cursor:pointer}.copy-btn:hover{background:rgba(255,255,255,.14)}
.copy-btn.is-done{background:#2f7a4f;border-color:#2f7a4f}.copy-btn.is-done span{visibility:hidden}.copy-btn.is-done::after{content:"✓";position:absolute;inset:0;display:grid;place-items:center}
.code-head{display:flex;align-items:center;justify-content:space-between;padding:6px 8px 6px 14px;border-bottom:1px solid rgba(255,255,255,.1);font:600 11.5px var(--mono);letter-spacing:.05em;text-transform:uppercase;color:#bdb4a6}
.code-head .copy-btn{position:relative;top:auto;right:auto}
.l-credit{display:flex;flex-wrap:wrap;gap:16px 32px;align-items:center;justify-content:space-between}.l-credit>div{flex:1 1 520px;border-left:3px solid var(--core);padding-left:16px}.l-credit b{font-size:17px}.l-credit p{margin:6px 0 0;color:var(--muted);font-size:15px;max-width:820px}
/* docs */
.d-layout{max-width:1320px;margin:0 auto;padding:0 24px;display:grid;grid-template-columns:240px minmax(0,1fr);gap:40px}
.ds-sidebar{position:sticky;top:60px;align-self:start;max-height:calc(100vh - 60px);overflow-y:auto;padding:28px 0 32px;scrollbar-width:thin}
.ds-mobile{display:none}
.ds-group{margin-bottom:20px}.ds-group-title{font:600 11.5px/1 var(--mono);letter-spacing:.08em;color:var(--faint);text-transform:uppercase;margin:0 10px 8px}
.ds-page{display:block;padding:7px 10px;border-radius:8px;color:var(--ink);text-decoration:none;font-size:15px}.ds-page:hover{background:var(--sunk);color:var(--ink)}
.ds-page.is-active{background:var(--accent-soft);color:var(--accent-ink);font-weight:650}
.ds-sub{margin:4px 0 8px 10px;border-left:1px solid var(--line);padding-left:6px}
.ds-sec{display:flex;gap:8px;padding:4px 8px;border-radius:6px;color:var(--muted);text-decoration:none;font-size:13.5px;line-height:1.4}.ds-sec:hover{color:var(--ink);background:var(--sunk)}
.ds-sec[aria-current]{color:var(--accent-ink);background:var(--accent-soft)}
.ds-sec .doc-num,.dr-link .doc-num{font:500 11px/1.9 var(--mono);color:var(--faint);flex:0 0 auto}
.ds-back{display:block;margin:12px 10px 0;font-size:14px;color:var(--muted);text-decoration:none}.ds-back:hover{color:var(--ink)}
.dc-main{display:grid;grid-template-columns:minmax(0,760px) 210px;gap:48px;padding:32px 0 0;min-width:0}
.dc-article{min-width:0}
.dc-crumb{font-size:13.5px;color:var(--faint);display:flex;gap:8px;align-items:center}.dc-crumb a{color:var(--muted);text-decoration:none}.dc-crumb a:hover{color:var(--ink);text-decoration:underline}
.dc-article h1{font-size:clamp(28px,3.4vw,38px);line-height:1.2;letter-spacing:-.015em;margin:10px 0 10px}
.dc-lead{font-size:18px;color:var(--muted);margin:0 0 18px}
.dc-meta{display:grid;grid-template-columns:1fr auto;gap:0;border:1px solid var(--line);border-radius:12px;background:var(--surface);margin-bottom:12px}
.dc-meta>div{padding:12px 16px}.dc-meta>div+div{border-left:1px solid var(--line)}.dc-meta .dm-k{display:block;font:600 11px/1.4 var(--mono);letter-spacing:.06em;color:var(--faint);text-transform:uppercase}.dc-meta b{font-size:15px;font-weight:600}
.doc-intro{margin:20px 0 4px;padding:14px 18px;border-radius:12px;background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 25%,var(--line))}.doc-intro p{margin:6px 0}
.doc-section{padding:28px 0 6px;border-top:1px solid var(--line);margin-top:28px}
.dc-body>.doc-section:first-child{margin-top:20px}
.doc-section h2{display:flex;align-items:baseline;gap:12px;font-size:23px;line-height:1.3;margin:0 0 12px;scroll-margin-top:80px}
.doc-section h2 .doc-num{font:600 13px/1 var(--mono);color:var(--accent-ink);background:var(--accent-soft);padding:5px 7px;border-radius:6px;flex:0 0 auto;transform:translateY(-2px)}
.doc-anchor{margin-left:auto;color:var(--faint);text-decoration:none;font-size:18px;opacity:0;transition:opacity .15s}.doc-section h2:hover .doc-anchor,.doc-anchor:focus{opacity:1}
.doc-section h3{font-size:18px;margin:22px 0 8px;scroll-margin-top:80px}
.dc-body p,.dc-body li{max-width:70ch}.dc-body p{margin:10px 0}
.dc-body ul,.dc-body ol{padding-left:1.3em;margin:10px 0}.dc-body li{margin:5px 0}.dc-body li::marker{color:var(--faint)}
.dc-body strong{font-weight:650}
.faq{border:1px solid var(--line);border-radius:10px;background:var(--surface);margin:8px 0;transition:border-color .15s}.faq:hover{border-color:var(--line-strong)}
.faq summary{cursor:pointer;padding:12px 16px;font-weight:600;list-style:none;display:flex;justify-content:space-between;gap:12px}.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";color:var(--muted);font-size:18px;line-height:1;transition:transform .15s}.faq[open] summary::after{transform:rotate(45deg)}
.faq>*:not(summary){margin-left:16px;margin-right:16px}.faq>*:last-child{margin-bottom:14px}
.dc-pager{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:44px}
.dc-pager a{display:flex;flex-direction:column;gap:2px;padding:14px 16px;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--ink);text-decoration:none;transition:border-color .15s}.dc-pager a:hover{border-color:var(--ink)}
.dc-pager .dp-k{font-size:13px;color:var(--muted)}.dc-pager b{font-size:16px}.dp-next{text-align:right;align-items:flex-end}
.dc-rail{position:sticky;top:84px;align-self:start;max-height:calc(100vh - 100px);overflow-y:auto;scrollbar-width:thin}
.dc-rail-title{font:600 11.5px/1 var(--mono);letter-spacing:.08em;color:var(--faint);text-transform:uppercase;margin-bottom:10px}
.dr-link{display:flex;gap:8px;padding:4px 0 4px 10px;border-left:2px solid var(--line);color:var(--muted);text-decoration:none;font-size:13.5px;line-height:1.4}.dr-link:hover{color:var(--ink);border-left-color:var(--line-strong)}
.dr-link[aria-current]{color:var(--accent-ink);border-left-color:var(--accent);font-weight:600}
.dr-top{display:block;margin-top:14px;font-size:13px;color:var(--muted);text-decoration:none}.dr-top:hover{color:var(--ink)}
@media(min-width:1181px){.ds-desktop .ds-sub{display:none}}
@media(max-width:1180px){.dc-main{grid-template-columns:minmax(0,1fr)}.dc-rail{display:none}}
@media(max-width:860px){.d-layout{grid-template-columns:1fr;gap:0;padding:0 16px}.ds-sidebar{position:sticky;top:60px;z-index:10;max-height:none;overflow:visible;padding:0;margin:0 -16px;background:var(--bg);border-bottom:1px solid var(--line)}.ds-desktop{display:none}
.ds-mobile{display:block}.ds-mobile summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:10px;padding:11px 16px;font-weight:600;font-size:15px}.ds-mobile summary::-webkit-details-marker{display:none}
.ds-mobile summary::before{content:"☰";color:var(--muted)}.ds-mobile summary .dsm-cur{margin-left:auto;color:var(--muted);font-weight:500;font-size:14px;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ds-mobile[open] .ds-nav{max-height:70vh;overflow-y:auto;padding:4px 10px 14px;border-top:1px solid var(--line)}
.dc-main{padding-top:20px}.dc-meta{grid-template-columns:1fr}.dc-meta>div+div{border-left:0;border-top:1px solid var(--line)}.doc-section h2{font-size:20px}.dc-pager{grid-template-columns:1fr}.dp-next{text-align:left;align-items:flex-start}.doc-anchor{opacity:1}}
`;
}
