/**
 * Localized text builders for in-chat control-command replies.
 *
 * Connector outbound text has no next-intl server context (the bus runs
 * headless in the webview), so — exactly like `help/build-help-surface.ts` —
 * this module hardcodes concise bilingual (zh / en) strings rather than
 * pulling from `i18n/messages`. Keeps confirmations identical across every
 * adapter regardless of A2UI capability (all replies are plain text).
 */

import type { ControlCommandName } from "./parse"
import type { DispatchRule } from "@/lib/db/connector-types"
import { SSH_WORKSPACE_CHANNEL_REFUSAL } from "@/lib/connectors/ssh-workspace-channel"

/**
 * Every control command's one-line description, zh and en apart, so a surface
 * that localizes on its own (Feishu's `/` panel, `adapters/lark/slash-commands`)
 * can take one language and `/commands` can print both.
 */
export const COMMAND_DESCRIPTIONS: Record<ControlCommandName, { zh: string; en: string }> = {
  help: { zh: "查看帮助与快捷入口", en: "show help and shortcuts" },
  commands: { zh: "显示此命令列表", en: "show this list" },
  status: { zh: "查看当前会话设置", en: "show current settings" },
  sessions: { zh: "列出本会话的所有子会话", en: "list sessions" },
  dir: { zh: "查看工作目录上下文", en: "working-dir context" },
  new: { zh: "新建并切换到新会话", en: "start a new session" },
  switch: { zh: "切换到指定会话", en: "switch session" },
  resume: { zh: "恢复之前的会话", en: "resume an earlier session" },
  automation: {
    zh: "暂停、恢复或取消本会话的 Workflow/Bot 订阅",
    en: "pause, resume or cancel this conversation’s Workflow/Bot subscriptions",
  },
  mode: { zh: "切换行为/审批模式", en: "behaviour or approval mode" },
  model: { zh: "切换模型", en: "switch model" },
  reasoning: { zh: "思考强度", en: "effort" },
  character: { zh: "切换角色", en: "switch character" },
  team: { zh: "绑定/解绑 Agent 团队", en: "bind a team" },
  workflow: { zh: "绑定/解绑可视化工作流", en: "bind a workflow" },
  agent: {
    zh: "查看/关闭话题激活或启动免 @ 探测",
    en: "topic activation and delivery probe",
  },
  goal: { zh: "启动/管理持续目标", en: "start or manage a goal" },
  tasks: { zh: "列出本会话定时任务", en: "list scheduled tasks" },
  schedule: { zh: "创建或关闭定时任务", en: "create or stop a scheduled task" },
  handoff: { zh: "把委派任务交给人", en: "hand a delegated task to a person" },
  delegate: { zh: "把进行中的任务转为委派", en: "promote a running task to a delegation" },
  auth: { zh: "授权或撤销使用你自己的账号", en: "authorize or revoke use of your own account" },
  bind: {
    zh: "用一次性绑定码验证为宿主本人账号",
    en: "verify your own Host-owner account with a one-time bind code",
  },
}

/** The commands `/commands` lists, in its order, with their usage. */
const COMMAND_HELP: Array<{ name: ControlCommandName; usage: string }> = [
  { name: "commands", usage: "/commands" },
  { name: "status", usage: "/status" },
  { name: "sessions", usage: "/sessions [all]" },
  { name: "new", usage: "/new" },
  { name: "switch", usage: "/switch <id|标题>" },
  { name: "resume", usage: "/resume <#n|id|标题>" },
  { name: "bind", usage: "/bind <code>" },
  { name: "model", usage: "/model <名称>" },
  { name: "automation", usage: "/automation pause|resume|cancel|status" },
  { name: "mode", usage: "/mode assistant|delegate|draft|silent|yolo|prompt" },
  { name: "reasoning", usage: "/reasoning low|medium|high|xhigh|max" },
  { name: "character", usage: "/character <id|名称>" },
  { name: "team", usage: "/team <名称|off>" },
  { name: "delegate", usage: "/delegate [run:<任务>] [标题]" },
  { name: "handoff", usage: "/handoff [run:<任务>] [姓名] | back [备注]" },
  { name: "auth", usage: "/auth | /auth revoke" },
  { name: "workflow", usage: "/workflow <名称|id|off>" },
  { name: "goal", usage: "/goal <目标|status|pause|resume|stop>" },
  { name: "agent", usage: "/agent status|off|verify" },
  { name: "tasks", usage: "/tasks" },
  { name: "schedule", usage: "/schedule <间隔> <提示词> | cron <表达式> <提示词> | off <n|id>" },
  { name: "dir", usage: "/dir" },
]

export function renderHelp(): string {
  const lines = ["可用命令 / Available commands:"]
  for (const c of COMMAND_HELP) {
    const desc = COMMAND_DESCRIPTIONS[c.name]
    lines.push(`• ${c.usage} — ${desc.zh} / ${desc.en}`)
  }
  return lines.join("\n")
}

export function renderUnknown(name: string): string {
  return `未知命令 / Unknown command: /${name}\n发送 /help 查看可用命令 / send /help for the list`
}

export function renderDenied(): string {
  return "你没有权限在此会话执行该命令 / You're not allowed to run this command here"
}

/**
 * Reply when `/goal` create is blocked by the v49 guard — the conversation
 * hasn't opted into goal driving (`ConversationOverrideRow.allowGoalDriving`).
 */
export function renderGoalBlocked(): string {
  return [
    "该会话未开启目标驱动 / Goal driving isn't enabled for this conversation.",
    "在 App 的 收件箱 → 会话覆盖 中开启「允许目标驱动」后重试 / Enable it in the app under Inbox → Conversation override, then try again.",
  ].join("\n")
}

/** Usage hint for `/goal` (unknown subcommand / no session). */
export function renderGoalUsage(): string {
  return "用法 / Usage: /goal <目标 objective> · /goal status · /goal pause · /goal resume · /goal stop"
}

/** Per-command usage hint, shown when arg validation fails. */
export function renderUsage(name: ControlCommandName): string {
  const entry = COMMAND_HELP.find((c) => c.name === name)
  const usage = entry?.usage ?? `/${name}`
  return `用法 / Usage: ${usage}`
}

export interface StatusView {
  /**
   * The named behaviour preset the resolved axes add up to, or `custom` plus
   * the axes when they add up to none.
   *
   * `mode` below stays as the legacy three-value mirror. It had to: a
   * `delegate` conversation mirrors to `auto`, so a reader of `mode` alone
   * could not tell that the bot answers in the background rather than in the
   * thread. Reporting both is what makes the mirror's lossiness visible
   * instead of misleading.
   */
  behaviour: string
  mode: string
  model: string
  provider: string
  character: string
  reasoning: string
  approvalMode: string
  team: string
  /**
   * The character team that answers a group as a room (ADR-0177), or
   * why it does not here: none bound, or a one-to-one chat it never applies to.
   */
  characterTeam: string
  workflow: string
  routeSource: string
  matchedRule: string
  responseAdapter: string
  enabledRules: string[]
  sessionTitle: string
  sessionIdPrefix: string
  /**
   * Optional "assignee" line (slice 1A). Rendered between mode and model
   * when the conversation is assigned so the reader can connect a routing
   * source of "assignment" to who holds the conversation.
   */
  assignee?: string
}

/** Render the current assignee for `/status` (bilingual, no i18n at this layer). */
export function renderAssignee(
  assignee: { kind: "human" | "character" | "team"; id?: string; label?: string } | undefined
): string | undefined {
  if (!assignee) return undefined
  if (assignee.kind === "human") return "人工 / me"
  const name = assignee.label?.trim() || assignee.id?.trim() || "?"
  return assignee.kind === "team" ? `团队 / team: ${name}` : `角色 / character: ${name}`
}

export interface AgentTopicStatusView {
  policy: string
  active: boolean
  expiresAt?: number
  queueDepth: number
  activeRunId?: string
  dispatchMode: string
  readiness: string
  recoveryCount: number
}

export function renderAgentTopicStatus(v: AgentTopicStatusView): string {
  return [
    "话题 Agent 状态 / Topic Agent status:",
    `• 激活 / active: ${v.active ? "是 / yes" : "否 / no"}`,
    `• 策略 / policy: ${v.policy}`,
    `• 过期 / expires: ${v.expiresAt ? new Date(v.expiresAt).toISOString() : "—"}`,
    `• 运行中派发 / active-run dispatch: ${v.dispatchMode}`,
    `• 队列 / queue depth: ${v.queueDepth}`,
    `• 当前运行 / active run: ${v.activeRunId ?? "—"}`,
    `• 投递就绪 / delivery readiness: ${v.readiness}`,
    `• 待恢复 / recovery required: ${v.recoveryCount}`,
  ].join("\n")
}

export function confirmAgentOff(): string {
  return "已关闭当前话题的免 @ 激活；再次 @机器人可重新激活 / Topic activation closed; @bot to reactivate"
}

export function confirmAgentProbeStarted(): string {
  return "探测已启动（10 分钟）：请在群里发送一条不 @机器人的消息 / Probe started for 10 minutes; send one group message without @"
}

export function renderStatus(v: StatusView): string {
  const lines = [
    "当前 /status 事件的实际路由 / Actual route for this /status event:",
    `• 来源 / source: ${v.routeSource}`,
    `• 匹配规则 / matched rule: ${v.matchedRule}`,
    `• 回复 Adapter / response adapter: ${v.responseAdapter}`,
    `• 行为 / behaviour: ${v.behaviour}`,
    `• 模式 / mode: ${v.mode}`,
    ...(v.assignee ? [`• 分配 / assignee: ${v.assignee}`] : []),
    `• 模型 / model: ${v.model}`,
    `• 提供商 / provider: ${v.provider}`,
    `• 审批 / approval: ${v.approvalMode}`,
    `• 思考强度 / reasoning: ${v.reasoning}`,
    `• 角色 / character: ${v.character}`,
    `• 团队 / team: ${v.team}`,
    `• 角色团队 / character team: ${v.characterTeam}`,
    `• 工作流 / workflow: ${v.workflow}`,
    `• 会话 / session: ${v.sessionTitle} (${v.sessionIdPrefix})`,
    "已启用规则（优先级顺序） / Enabled rules (priority order):",
    ...(v.enabledRules.length > 0 ? v.enabledRules : ["无 / none"]),
    "后续消息会按其文本、发送者和频道重新匹配，结果可能不同 / Future messages are matched again by their text, sender, and channel, so their route may differ.",
  ]
  return lines.join("\n")
}

export function sourceLabel(source: string): string {
  const labels: Record<string, string> = {
    override: "会话覆盖 / conversation override",
    assignment: "会话分配 / assignment",
    rule: "路由规则 / dispatch rule",
    "instance-default": "Adapter 默认 / adapter default",
    none: "系统默认 / system default",
    "conversation-override": "会话覆盖 / conversation override",
    "dispatch-rule": "路由规则 / dispatch rule",
    "adapter-default": "Adapter 默认 / adapter default",
    "system-default": "系统默认 / system default",
    "target-managed": "执行目标管理 / managed by execution target",
  }
  return labels[source] ?? source
}

export function renderDispatchRuleSummary(rule: DispatchRule, priority: number): string {
  const label = rule.name?.trim() ? `${rule.name.trim()} (${rule.id})` : rule.id
  const targets = [
    rule.action.teamId?.trim() ? `team:${rule.action.teamId.trim()}` : undefined,
    rule.action.workflowId?.trim() ? `workflow:${rule.action.workflowId.trim()}` : undefined,
    rule.action.characterId?.trim() ? `character:${rule.action.characterId.trim()}` : undefined,
    rule.action.respondViaAdapterId?.trim()
      ? `respond-via:${rule.action.respondViaAdapterId.trim()}`
      : undefined,
  ].filter((value): value is string => Boolean(value))
  return `${priority}. ${label} → ${targets.length > 0 ? targets.join(", ") : "无目标 / no target"}`
}

/**
 * Annotate a value that came from the BOT-instance default (W1) rather than a
 * per-conversation override, so `/status` readers can tell the two apart.
 */
export function withBotDefault(value: string): string {
  return `${value}（bot 默认 / bot default）`
}

export function withSource(value: string, source: string): string {
  return `${value}（${sourceLabel(source)}）`
}

export interface SessionLine {
  title: string
  idPrefix: string
  active: boolean
}

export function renderSessions(
  lines: SessionLine[],
  scope: "conversation" | "chat" = "conversation"
): string {
  if (lines.length === 0) {
    return scope === "chat"
      ? "本私聊暂无会话 / No sessions in this private chat yet"
      : "本会话暂无子会话 / No sessions yet"
  }
  const out = [
    scope === "chat" ? "本私聊的会话 / Sessions in this private chat:" : "会话列表 / Sessions:",
  ]
  lines.forEach((s, i) => {
    out.push(`${i + 1}. ${s.title} (${s.idPrefix})${s.active ? "  ← 当前 / active" : ""}`)
  })
  return out.join("\n")
}

export function renderDir(summary: string): string {
  return `工作目录上下文 / Working context:\n${summary}`
}

// ── Confirmations ──────────────────────────────────────────────────────────

export function confirmMode(mode: string): string {
  return `已切换模式 / Mode set: ${mode}`
}
export function denyAssistantWithTarget(targetKind: "team" | "workflow"): string {
  const nounZh = targetKind === "team" ? "团队" : "工作流"
  const nounEn = targetKind === "team" ? "team" : "workflow"
  const clearCmd = targetKind === "team" ? "/team off" : "/workflow off"
  return (
    `无法切换到「助理」：当前会话已绑定${nounZh}，自动执行固定走后台「委派」。 / ` +
    `Cannot switch to assistant: this conversation has a ${nounEn} bound, ` +
    "so automatic runs execute in the background as delegate.\n" +
    `如需后台自动执行请用 /mode delegate；如需单角色直接回答请先发送 ${clearCmd}。 / ` +
    `Use /mode delegate, or unbind first with ${clearCmd}.`
  )
}
export function confirmApprovalMode(mode: string): string {
  return `已切换审批模式 / Approval mode set: ${mode}`
}
export function confirmModel(model: string, provider?: string): string {
  return provider
    ? `已切换模型 / Model set: ${provider}/${model}`
    : `已切换模型 / Model set: ${model}`
}
export function denyUnknownProvider(provider: string): string {
  return (
    `未知服务商 / Unknown provider: ${provider}\n` +
    "请检查拼写，或在收件箱覆盖表单中设置自定义服务商。 / Check the spelling, or set a custom provider via the inbox override form."
  )
}
export function confirmReasoning(level: string): string {
  return `已设置思考强度 / Reasoning set: ${level}`
}
export function confirmCharacter(name: string): string {
  return `已切换角色 / Character set: ${name}`
}
export function confirmCharacterDisabled(): string {
  return "此会话已关闭角色 / Character disabled for this chat"
}
export function confirmCharacterInherited(): string {
  return "角色已恢复继承 / Character restored to inherited setting"
}
export function confirmTeam(name: string): string {
  return `已绑定团队 / Team bound: ${name}`
}
export function confirmTeamCleared(): string {
  return "已解绑团队 / Team unbound"
}
export function confirmTeamDisabled(): string {
  return "此会话已关闭团队（包括机器人默认团队）/ Team disabled for this chat (including the bot default)"
}
export function confirmWorkflow(name: string): string {
  return `已绑定工作流 / Workflow bound: ${name}`
}
export function confirmWorkflowCleared(): string {
  return "此会话已关闭工作流 / Workflow disabled for this chat"
}
export function denyWorkflowNotDeployed(name: string): string {
  return `工作流没有 active production deployment，无法绑定 / Workflow has no active production deployment: ${name}`
}
/**
 * Multiple workflows matched a `/workflow <name>` query — list the candidates
 * (capped upstream at 5) so the user can re-run with a more specific name or an
 * id. Bilingual header, then one `• name (idPrefix)` line per candidate.
 */
export function renderWorkflowAmbiguous(candidates: Array<{ id: string; name: string }>): string {
  const out = [
    "匹配到多个工作流，请用更精确的名称或 id / Multiple workflows matched — narrow by name or id:",
  ]
  for (const c of candidates) out.push(`• ${c.name} (${c.id.slice(0, 8)})`)
  return out.join("\n")
}
export function confirmNewSession(title: string, idPrefix: string, inThread = false): string {
  if (inThread) {
    return [
      `已在当前话题新建并切换会话 / New session in this thread: ${title} (${idPrefix})`,
      "在此话题内回复可继续；每条新的顶层消息都会新建独立会话。 / Reply in this thread to continue; each new top-level message starts a separate conversation.",
    ].join("\n")
  }
  return `已新建并切换会话 / New session: ${title} (${idPrefix})`
}
export function confirmSwitched(title: string, idPrefix: string, inThread = false): string {
  if (inThread) {
    return `当前话题已切换会话 / This thread switched to: ${title} (${idPrefix})`
  }
  return `已切换会话 / Switched to: ${title} (${idPrefix})`
}

/**
 * `/model a/b` where `a` is a real provider but not THIS channel's provider.
 *
 * Two readings exist — "switch to provider a, model b" and "keep the current
 * provider, model id is literally a/b" — and both are plausible on a channel
 * bound to an aggregator, where gateway-style ids carry a slash. Guessing
 * silently repoints the channel at a different vendor and the bill is where
 * you find out, so ask instead.
 */
export function denyAmbiguousModelArg(
  arg: string,
  provider: string,
  model: string,
  currentProvider: string
): string {
  return (
    `参数有歧义 / Ambiguous argument: ${arg}\n` +
    `当前服务商 / Current provider: ${currentProvider}\n` +
    `· 切换服务商 / Switch provider: /model ${provider}:${model}\n` +
    `· 保持服务商，仅设模型 / Keep provider, set model only: /model ${currentProvider}:${arg}`
  )
}

export function renderAutomation(
  action: "pause" | "resume" | "cancel" | "status",
  paused: boolean
): string {
  if (action === "cancel")
    return "已取消本会话已接受的自动化任务；新消息仍可触发 / Accepted automation work cancelled; future messages may trigger new work."
  return paused
    ? "本会话自动化订阅已暂停：保留待处理任务，运行中的任务继续完成 / Subscriptions paused: queued work retained; running work may finish."
    : "本会话自动化订阅已恢复 / Subscriptions active."
}

export interface CrossChannelSessionLine {
  title: string
  idPrefix: string
  originLabel: string
  continuityState?: string
  active: boolean
}

export function renderCrossChannelSessions(lines: readonly CrossChannelSessionLine[]): string {
  if (lines.length === 0) {
    return "暂无可跨渠道续办的会话 / No continuable sessions across channels yet"
  }
  const out = [
    "跨渠道可续办会话（使用 /resume #序号 或会话 ID 在本私聊继续） / Cross-channel continuable sessions (use /resume #<n> or session id):",
  ]
  lines.forEach((entry, idx) => {
    const stateTag = entry.continuityState ? ` [${entry.continuityState}]` : ""
    const activeTag = entry.active ? "  ← 当前 / active" : ""
    out.push(
      `#${idx + 1}. [${entry.originLabel}] ${entry.title} (${entry.idPrefix})${stateTag}${activeTag}`
    )
  })
  return out.join("\n")
}

export function confirmCrossChannelResumed(
  title: string,
  idPrefix: string,
  originLabel: string,
  continuityState?: string,
  continuityWarning?: string
): string {
  const stateSuffix = continuityState ? ` · ${continuityState}` : ""
  const base = `已在本私聊续接跨渠道会话 / Resumed cross-channel session here: [${originLabel}] ${title} (${idPrefix})${stateSuffix}`
  return continuityWarning ? `${base}\n⚠️ ${continuityWarning}` : base
}

export function renderResumeSnapshotExpired(query: string): string {
  return (
    `会话列表编号 ${query} 已过期，请先重新发送 /sessions all 获取最新编号，或直接使用会话 ID 前缀 / ` +
    `Session list index ${query} has expired — run /sessions all again or pass a session ID prefix.`
  )
}

export function denyResumeSshWorkspace(title: string): string {
  return (
    `「${title}」在另一台机器上的 SSH 文件夹中工作，只在桌面端保持连接时运行；机器人与 IM 渠道需要在那台机器上安装 Cognia Host。 / ` +
    `"${title}": ${SSH_WORKSPACE_CHANNEL_REFUSAL}`
  )
}

export function renderResumeNotFound(query: string): string {
  return `未找到匹配的可续办会话：${query}（可先发送 /sessions all 查看列表） / No matching session "${query}" (send /sessions all to list)`
}

export function denyCrossChannelRequiresPrivate(): string {
  return "跨渠道会话查看与续办仅限一对一私聊使用 / Cross-channel session listing and continuation are only available in private direct chats"
}

export function denyCrossChannelRequiresHostOwner(): string {
  return (
    "仅已验证的宿主本人账号可执行跨渠道续办。请在桌面端「联系人资料」绑定本人账号或生成一次性 /bind 绑定码。 / " +
    "Only verified Host-owner accounts may access cross-channel sessions. Bind your account in Contact Profile or generate a one-time /bind code."
  )
}

export function confirmHostOwnerBound(remoteUserId: string): string {
  return `已验证并绑定为宿主本人账号（${remoteUserId}）；现在可在本私聊使用 /sessions all 与 /resume / Verified as Host-owner account (${remoteUserId}); /sessions all and /resume are now enabled in private DMs`
}

export function denyBindRequiresPrivate(): string {
  return "请在一对一私聊中发送 /bind <code> / Send /bind <code> in a private direct chat"
}

export function denyBindInvalid(reason: string, attemptsRemaining?: number): string {
  if (reason === "missing_code") {
    return "用法 / Usage: /bind <code>"
  }
  if (reason === "expired" || reason === "no_active_code") {
    return "绑定码不存在或已过期，请在桌面端重新生成 / Bind code missing or expired; generate a new code on the Host"
  }
  if (reason === "locked_out") {
    return "错误次数过多，当前绑定码已作废，请在桌面端重新生成 / Too many failed attempts; bind code invalidated"
  }
  const suffix =
    typeof attemptsRemaining === "number"
      ? `（剩余尝试 ${attemptsRemaining} 次 / ${attemptsRemaining} attempt(s) left）`
      : ""
  return `绑定码无效 / Invalid bind code${suffix}`
}
