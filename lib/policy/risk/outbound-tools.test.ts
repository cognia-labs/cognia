import {
  isOutboundToolId,
  isRiskExternalSendToolId,
  normalizeScopedToolId,
  normalizeToolId,
  OUTBOUND_TOOL_IDS,
  OUTBOUND_TOOLS_OUTSIDE_RISK,
  RISK_EXTERNAL_SEND_TOOL_IDS,
  SCOPED_OUTBOUND_TOOL_IDS,
  mayBeOutboundCall,
  mayWriteToGithub,
  SHELL_TOOL_IDS,
} from "./outbound-tools"

describe("normalizeToolId", () => {
  it("keeps the last `__` segment, trimmed, lowercased, and unifies `-`/`_`", () => {
    expect(normalizeToolId("mcp__cognia-tools__Send_Email ")).toBe("send_email")
    expect(normalizeToolId("mcp__personal-outlook__send-mail")).toBe("send_mail")
    expect(normalizeToolId("mcp__personal-google-calendar__create-event")).toBe("create_event")
    expect(normalizeToolId("im_broadcast")).toBe("im_broadcast")
    expect(normalizeToolId("  DEPLOY_SITE")).toBe("deploy_site")
  })
})

describe("outbound tool lists", () => {
  it("pins the risk classifier's external-send set", () => {
    expect([...RISK_EXTERNAL_SEND_TOOL_IDS].sort()).toEqual([
      "accept_calendar_event",
      "cancel_calendar_event",
      "connector_send",
      "create_calendar_event",
      "create_drive_item_share_link",
      "create_mail_rule",
      "create_my_calendar_permission",
      "create_specific_calendar_event",
      "decline_calendar_event",
      "delete_calendar_event",
      "delete_specific_calendar_event",
      "deploy_site",
      "filespace_enable_webdav",
      "filespace_share",
      "forward_calendar_event",
      "forward_email",
      "forward_mail_message",
      "forward_shared_mailbox_mail",
      "graph_batch",
      "lark_calendar_book_room",
      "lark_calendar_create_event",
      "lark_calendar_delete_event",
      "lark_calendar_rsvp",
      "lark_calendar_update_event",
      "lark_task_add_to_tasklist",
      "lark_task_assign",
      "lark_task_create",
      // A change through an API the user imported.
      "openapi_write",
      "reply_all_mail_message",
      "reply_all_shared_mailbox_mail",
      "reply_email",
      "reply_mail_message",
      "reply_shared_mailbox_mail",
      "send_calendar_invite",
      "send_draft_message",
      "send_email",
      "send_mail",
      "send_message",
      "send_shared_mailbox_draft",
      "send_shared_mailbox_mail",
      "share_drive_item",
      // The team files module's writes (ADR-0262 S6): what an agent puts in
      // a workspace, everyone in it sees.
      "team_files_move",
      "team_files_trash",
      "team_files_upload",
      "tentatively_accept_calendar_event",
      "update_calendar_event",
      "update_mail_rule",
      "update_my_calendar_permission",
      "update_specific_calendar_event",
    ])
  })

  // The deliberate gap between the two consumers: outbound tools the risk
  // classifier does not count yet (see the module comment). Shrinking it means
  // moving an id into the risk set, which changes plan gating; growing it
  // means a new outbound tool the classifier should probably count.
  it("pins the outbound tools outside the risk set", () => {
    expect([...OUTBOUND_TOOLS_OUTSIDE_RISK].sort()).toEqual([
      "connectors_send_message",
      "im_broadcast",
      "im_create_chat",
      "im_dispatch_task",
      "team_post_to_chat",
    ])
    for (const id of OUTBOUND_TOOLS_OUTSIDE_RISK) {
      expect(RISK_EXTERNAL_SEND_TOOL_IDS.has(id)).toBe(false)
    }
  })

  it("reviews exactly the union of both lists", () => {
    expect(OUTBOUND_TOOL_IDS.size).toBe(
      RISK_EXTERNAL_SEND_TOOL_IDS.size + OUTBOUND_TOOLS_OUTSIDE_RISK.size
    )
    for (const id of [...RISK_EXTERNAL_SEND_TOOL_IDS, ...OUTBOUND_TOOLS_OUTSIDE_RISK]) {
      expect(OUTBOUND_TOOL_IDS.has(id)).toBe(true)
    }
  })

  it("keeps self-addressed and membership-only tools out", () => {
    for (const id of [
      "send_session_message",
      "team_send_message",
      "im_invite_members",
      "im_remove_members",
      "im_update_chat",
      "im_resolve_contact",
      "build_site",
      "filespace_list",
    ]) {
      expect(isOutboundToolId(id)).toBe(false)
    }
  })

  it("matches MCP wire names including Outlook exfil/batch/share, Lark writes, and server-scoped calendar/filter tools without colliding on unrelated MCPs (F24, A1, C4.1)", () => {
    expect(isOutboundToolId("mcp__cognia-skills__im_broadcast")).toBe(true)
    expect(isOutboundToolId("mcp__cognia-team__team_post_to_chat")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__send-mail")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__reply-mail-message")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__create-calendar-event")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__graph-batch")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__share-drive-item")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__create-drive-item-share-link")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__create-mail-rule")).toBe(true)
    expect(isOutboundToolId("mcp__personal-outlook__create-subscription")).toBe(true)
    expect(isOutboundToolId("mcp__personal-google-calendar__create-event")).toBe(true)
    expect(isOutboundToolId("mcp__google-calendar__delete-event")).toBe(true)
    expect(isOutboundToolId("mcp__personal-gmail__create_filter")).toBe(true)
    expect(isOutboundToolId("lark_calendar_create_event")).toBe(true)
    expect(isOutboundToolId("lark_calendar_book_room")).toBe(true)
    expect(isOutboundToolId("lark_task_assign")).toBe(true)
    expect(isOutboundToolId("lark_task_create")).toBe(true)
    expect(isRiskExternalSendToolId("mcp__personal-google-calendar__create-event")).toBe(true)
    // Generic bare names on unrelated MCP servers must NOT false-positive.
    expect(isOutboundToolId("mcp__stripe__create-event")).toBe(false)
    expect(isOutboundToolId("mcp__analytics__update-event")).toBe(false)
    expect(isOutboundToolId("mcp__jira__create_filter")).toBe(false)
    expect(isOutboundToolId("mcp__stripe__create-subscription")).toBe(false)
    expect(isRiskExternalSendToolId("mcp__stripe__create-event")).toBe(false)
    expect(normalizeScopedToolId("mcp__Personal-Google-Calendar__Create-Event")).toBe(
      "mcp__personal_google_calendar__create_event"
    )
    expect(SCOPED_OUTBOUND_TOOL_IDS.size).toBeGreaterThan(0)
  })
})

describe("mayWriteToGithub (ADR-0239 phase 2)", () => {
  it("is true for shell tools and integration actions, by name only", () => {
    for (const name of [
      "Bash",
      "mcp__cognia-tools__sandbox_bash",
      "shell_execute_advanced",
      "start_process",
      "integration__github-delivery__github__commentpr",
      "mcp__cognia-plugin-tools__integration__github-delivery__github__mergepr",
    ]) {
      expect(mayWriteToGithub(name)).toBe(true)
    }
    for (const name of ["Read", "send_email", "mcp__github__create_issue", "my_integration_tool"]) {
      expect(mayWriteToGithub(name)).toBe(false)
    }
    expect([...SHELL_TOOL_IDS].sort()).toEqual(
      ["bash", "sandbox_bash", "shell_execute_advanced", "start_process"].sort()
    )
  })

  it("passes a shell call on only when its arguments mention gh", () => {
    expect(mayWriteToGithub("Bash", { command: "gh pr create" })).toBe(true)
    expect(mayWriteToGithub("Bash", { command: "cd x && gh api -X POST y" })).toBe(true)
    expect(mayWriteToGithub("start_process", { program: "gh", args: ["pr", "merge"] })).toBe(true)
    expect(mayWriteToGithub("Bash", { command: "ls -la" })).toBe(false)
    expect(mayWriteToGithub("Bash", { command: "echo ghost" })).toBe(false)
    expect(mayWriteToGithub("integration__p__github__mergepr", {})).toBe(true)
  })

  it("adds GitHub candidates to the outbound tools for a cheap gate", () => {
    expect(mayBeOutboundCall("im_broadcast")).toBe(true)
    expect(mayBeOutboundCall("Bash")).toBe(true)
    expect(mayBeOutboundCall("Read")).toBe(false)
  })
})

const DECLARED_MODULE_TOOLS = [
  {
    module: "crate",
    stage: "stable",
    declare: {
      crate_list: { consent: "allow", effect: "read" },
      crate_tidy: { consent: "ask", effect: "write" },
      Crate_Send: { consent: "per-call", effect: "outbound", cancellable: false },
      crate_unlock: { consent: "ask", effect: "read", secrets: true },
    },
    load: async () => ({}),
  },
]

/** Load `load()` against a registry in which a module declares tools (ADR-0250 §14 amendment). */
async function withDeclaredModuleTools<T>(load: () => Promise<T>): Promise<T> {
  let loaded!: T
  await jest.isolateModulesAsync(async () => {
    jest.doMock("@/lib/modules/generated/tools", () => ({ MODULE_TOOLS: DECLARED_MODULE_TOOLS }))
    loaded = await load()
  })
  jest.dontMock("@/lib/modules/generated/tools")
  return loaded
}

describe("module-contributed tools", () => {
  it("counts a tool declared outbound in both sets, by its normalized name", async () => {
    const outbound = await withDeclaredModuleTools(() => import("./outbound-tools"))
    expect(outbound.RISK_EXTERNAL_SEND_TOOL_IDS.has("crate_send")).toBe(true)
    expect(outbound.isOutboundToolId("mcp__cognia-plugin-tools__Crate_Send")).toBe(true)
    expect(outbound.isOutboundToolId("crate_tidy")).toBe(false)
    expect(outbound.isOutboundToolId("crate_list")).toBe(false)
  })
})
