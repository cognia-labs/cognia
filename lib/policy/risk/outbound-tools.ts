/**
 * The one list of agent-callable tools that send something to someone.
 *
 * Two consumers read it, for two different questions:
 *
 * - The risk classifier (ADR-0070) asks what a roster *can reach*. Its
 *   `external-send` surface is {@link RISK_EXTERNAL_SEND_TOOL_IDS}: tools that
 *   can deliver to a recipient the requester did not name.
 * - The outbound policy engine (ADR-0239) asks *who this call delivers to*.
 *   It reviews every tool in {@link OUTBOUND_TOOL_IDS}, including ones whose
 *   usual target is the requester's own thread, because that is a question
 *   about the arguments, not the tool.
 *
 * The risk set is deliberately the smaller one. `team_post_to_chat` is offered
 * to every IM-triggered team; counting it as external-send would fail every
 * headless IM team run closed, which ADR-0070 rejected. The IM built-in skills
 * and the external-bridge send tool can reach arbitrary recipients and belong
 * in the risk set too, but adding them changes plan gating for every team and
 * goal that can use them, so that is a separate change made once the outbound
 * engine's shadow mode shows how many runs it touches. The gap is
 * {@link OUTBOUND_TOOLS_OUTSIDE_RISK}, pinned by `outbound-tools.test.ts`.
 *
 * A module-contributed tool declared `effect: "outbound"` (ADR-0250 §14
 * amendment) is counted by both, from its declaration.
 *
 * Near-leaf module: it reads only the module tool declarations, which are
 * data, so the classifier, the permission options and the engine can all
 * depend on it.
 */

import { moduleToolNamesWhere } from "@/lib/modules/tool-declarations"

/**
 * A tool id reduced to the name the tool was registered under: the last `__`
 * segment, so `mcp__cognia-tools__send_email` and `send_email` are the same
 * tool, trimmed and lowercased.
 */
export function normalizeToolId(id: string): string {
  const tail = id.split("__").pop() ?? id
  return tail.trim().toLowerCase().replace(/[-_]+/g, "_")
}

/**
 * Full MCP/tool name normalized segment-by-segment (`-`/`_` unified to `_`)
 * while preserving `__` server boundaries, so server-scoped outbound rules
 * match `mcp__personal-google-calendar__create-event` without colliding with
 * unrelated servers such as `mcp__stripe__create-event`.
 */
export function normalizeScopedToolId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .split("__")
    .map((segment) => segment.trim().replace(/[-_]+/g, "_"))
    .join("__")
}

/** What the risk classifier counts as `external-send` (ADR-0070). */
export const RISK_EXTERNAL_SEND_TOOL_IDS: ReadonlySet<string> = new Set([
  "connector_send",
  "send_message",
  "send_email",
  "send_mail",
  "reply_email",
  "forward_email",
  "send_calendar_invite",
  // Microsoft 365 / Outlook MCP (`@softeria/ms-365-mcp-server`) unambiguous
  // outbound mail, forwarding-rule, calendar, Drive sharing, and Graph batch
  // writes (normalized from hyphenated wire names, F24).
  "reply_mail_message",
  "reply_all_mail_message",
  "forward_mail_message",
  "send_draft_message",
  "create_mail_rule",
  "update_mail_rule",
  "send_shared_mailbox_mail",
  "reply_shared_mailbox_mail",
  "reply_all_shared_mailbox_mail",
  "forward_shared_mailbox_mail",
  "send_shared_mailbox_draft",
  "create_calendar_event",
  "create_specific_calendar_event",
  "update_calendar_event",
  "update_specific_calendar_event",
  "forward_calendar_event",
  "cancel_calendar_event",
  "delete_calendar_event",
  "delete_specific_calendar_event",
  "accept_calendar_event",
  "decline_calendar_event",
  "tentatively_accept_calendar_event",
  "create_my_calendar_permission",
  "update_my_calendar_permission",
  "graph_batch",
  "share_drive_item",
  "create_drive_item_share_link",
  // Built-in Lark Calendar & Task outbound/delegation writes (F24).
  "lark_calendar_create_event",
  "lark_calendar_update_event",
  "lark_calendar_rsvp",
  "lark_calendar_delete_event",
  "lark_calendar_book_room",
  "lark_task_assign",
  "lark_task_create",
  "lark_task_add_to_tasklist",
  // Module-contributed tools declared outbound (ADR-0250 §14 amendment), such
  // as an agent publishing a conversation's files as a public link or handing
  // out network-drive access (`filespace_share`, `filespace_enable_webdav`,
  // ADR-0222 §9), or publishing a Cognia Site (`deploy_site`), which cannot
  // be unsent: `takeDown` removes the Site, it does not restore the previous
  // version. `build_site` produces an immutable local version and is not.
  ...moduleToolNamesWhere((declaration) => declaration.effect === "outbound").map((name) =>
    normalizeToolId(name)
  ),
])

/**
 * Outbound tools the risk classifier does not count yet. See the module
 * comment for why this is a deliberate, temporary gap.
 */
export const OUTBOUND_TOOLS_OUTSIDE_RISK: ReadonlySet<string> = new Set([
  // Built-in IM skills (`lib/skills/built-in/im/`), by their `mcpToolName`.
  "im_broadcast",
  "im_create_chat",
  "im_dispatch_task",
  // An Agent Team posting into its own IM conversation or a sibling one.
  "team_post_to_chat",
  // The external bridge's one write tool (`lib/external-bridge/mcp-server/`).
  "connectors_send_message",
])

/**
 * Every tool whose call the outbound policy engine reviews (ADR-0239).
 *
 * Not outbound, on purpose: `send_session_message` and `team_send_message`
 * reach another of the user's own sessions or teammates, never a third party;
 * `im_invite_members` and `im_update_chat` change who is in a chat or what it
 * is called without delivering content.
 */
export const OUTBOUND_TOOL_IDS: ReadonlySet<string> = new Set([
  ...RISK_EXTERNAL_SEND_TOOL_IDS,
  ...OUTBOUND_TOOLS_OUTSIDE_RISK,
])

/**
 * Server-scoped outbound tools whose bare names (`create_event`, `create_filter`,
 * `create_subscription`, …) are too generic to claim globally across unrelated
 * MCP servers (Stripe, analytics, Jira, etc.) without causing false positives.
 *
 * Each entry is normalized as `<server>__<tool>` and matches when
 * {@link normalizeScopedToolId} equals the entry or ends with `__<entry>`.
 */
export const SCOPED_OUTBOUND_TOOL_IDS: ReadonlySet<string> = new Set([
  // Google Calendar MCP (`@cocal/google-calendar-mcp`)
  "personal_google_calendar__create_event",
  "personal_google_calendar__create_events",
  "personal_google_calendar__update_event",
  "personal_google_calendar__delete_event",
  "personal_google_calendar__respond_to_event",
  "google_calendar__create_event",
  "google_calendar__create_events",
  "google_calendar__update_event",
  "google_calendar__delete_event",
  "google_calendar__respond_to_event",
  // Gmail MCP (`@gongrzhe/server-gmail-autoauth-mcp`) mail-forwarding filter rule
  "personal_gmail__create_filter",
  "gmail__create_filter",
  // Outlook / MS 365 MCP (`@softeria/ms-365-mcp-server`) external webhook subscription
  "personal_outlook__create_subscription",
  "outlook__create_subscription",
  "ms_365__create_subscription",
  "ms365__create_subscription",
])

/** True when `id` matches a server-scoped outbound tool entry. */
export function matchesScopedOutboundToolId(id: string): boolean {
  const full = normalizeScopedToolId(id)
  if (!full.includes("__")) return false
  for (const entry of SCOPED_OUTBOUND_TOOL_IDS) {
    if (full === entry || full.endsWith(`__${entry}`)) return true
  }
  return false
}

/** True when the risk classifier counts this tool id as `external-send`. */
export function isRiskExternalSendToolId(id: string): boolean {
  return RISK_EXTERNAL_SEND_TOOL_IDS.has(normalizeToolId(id)) || matchesScopedOutboundToolId(id)
}

/** True when the outbound policy engine reviews calls to this tool. */
export function isOutboundToolId(id: string): boolean {
  return OUTBOUND_TOOL_IDS.has(normalizeToolId(id)) || matchesScopedOutboundToolId(id)
}

/**
 * Shell tools by registered name: a call runs a command line, which may hold
 * a `gh` write (ADR-0239 phase 2, `lib/policy/action-review/gh-targets.ts`).
 */
export const SHELL_TOOL_IDS: ReadonlySet<string> = new Set([
  "bash",
  "sandbox_bash",
  "shell_execute_advanced",
  "start_process",
])

/**
 * True when a call might write to GitHub (ADR-0239 phase 2): an integration
 * action (`integration__<plugin>__<integration>__<action>`), or a shell tool
 * whose arguments mention `gh` (without `input`, any shell tool). Cheap, for
 * hot paths deciding whether to load the outbound planner at all; the planner
 * decides exactly from the parsed command and the integration registry.
 */
export function mayWriteToGithub(toolName: string, input?: unknown): boolean {
  if (/(^|__)integration__[^_]/.test(toolName.trim().toLowerCase())) return true
  if (!SHELL_TOOL_IDS.has(normalizeToolId(toolName))) return false
  if (input === undefined) return true
  let text: string
  try {
    text = typeof input === "string" ? input : (JSON.stringify(input) ?? "")
  } catch {
    return true
  }
  return /\bgh\b/.test(text)
}

/**
 * True when the outbound policy may review this call: {@link isOutboundToolId}
 * or {@link mayWriteToGithub}.
 */
export function mayBeOutboundCall(toolName: string, input?: unknown): boolean {
  return isOutboundToolId(toolName) || mayWriteToGithub(toolName, input)
}
