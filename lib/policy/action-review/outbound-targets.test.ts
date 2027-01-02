import { sha256Hex } from "@cognia/agent"

import { OUTBOUND_TOOL_IDS } from "@/lib/policy/risk/outbound-tools"

import {
  conversationTarget,
  extractOutboundTargets,
  mailTarget,
  originMatchFingerprint,
  outboundCategoryOf,
  outboundFingerprint,
  outboundRecipientId,
  personTarget,
  publicTarget,
  repositoryOnHost,
  repositoryTarget,
  siteTarget,
  teamWorkspaceTarget,
  toReviewTarget,
  unknownGithubTarget,
  unknownSiteTarget,
  type OutboundTarget,
} from "./outbound-targets"

const GROUP = "lark:bot-a:oc_123"

describe("conversationTarget", () => {
  it("names the chat and its adapter", () => {
    expect(conversationTarget(GROUP)).toEqual({
      kind: "conversation",
      channel: "bot-a",
      recipient: "conv:lark:bot-a:oc_123",
    })
  })

  it("drops the thread id so every thread of a chat is one recipient", () => {
    expect(conversationTarget(`${GROUP}:om_thread`)).toEqual(conversationTarget(GROUP))
  })

  it("keeps a Matrix room id that contains the separator", () => {
    expect(conversationTarget("matrix:bot-m:!room:example.org")?.recipient).toBe(
      "conv:matrix:bot-m:!room:example.org"
    )
    expect(conversationTarget("matrix:bot-m:!room:example.org:$event")?.recipient).toBe(
      "conv:matrix:bot-m:!room:example.org"
    )
  })

  it("rejects a malformed key", () => {
    expect(conversationTarget("lark:bot-a")).toBeUndefined()
    expect(conversationTarget("")).toBeUndefined()
    expect(conversationTarget("lark::oc_1")).toBeUndefined()
  })
})

describe("personTarget", () => {
  it("scopes the member to the bot", () => {
    expect(personTarget("bot-a", " ou_1 ")).toEqual({
      kind: "person",
      channel: "bot-a",
      recipient: "person:bot-a:ou_1",
    })
    expect(personTarget("bot-a", "ou_1")).not.toEqual(personTarget("bot-b", "ou_1"))
  })

  it("rejects an empty adapter or member", () => {
    expect(personTarget("", "ou_1")).toBeUndefined()
    expect(personTarget("bot-a", "  ")).toBeUndefined()
  })
})

describe("mailTarget", () => {
  it("lowercases and strips a display name", () => {
    expect(mailTarget("Ada Lovelace <Ada@Example.COM>")).toEqual({
      kind: "mail",
      channel: "mail",
      recipient: "mail:ada@example.com",
    })
    expect(mailTarget(" ada@example.com ")).toEqual(mailTarget("ADA@example.com"))
  })

  it("rejects what is not one address", () => {
    for (const bad of ["ada", "@example.com", "ada@", "a@b@c", "ada smith@example.com", ""]) {
      expect(mailTarget(bad)).toBeUndefined()
    }
  })
})

describe("extractOutboundTargets", () => {
  it("returns nothing for a tool that is not outbound", () => {
    expect(extractOutboundTargets("send_session_message", { sessionId: "s" })).toEqual([])
    expect(extractOutboundTargets("read_file", {})).toEqual([])
  })

  it("extracts every broadcast target, deduplicated across threads", () => {
    const targets = extractOutboundTargets("mcp__cognia-skills__im_broadcast", {
      conversationKeys: [GROUP, `${GROUP}:om_t`, "slack:bot-s:C1"],
      message: "hi",
    })
    expect(targets.map((t) => t.recipient)).toEqual([
      "conv:lark:bot-a:oc_123",
      "conv:slack:bot-s:C1",
    ])
  })

  it("marks a malformed broadcast key unknown instead of dropping it", () => {
    const targets = extractOutboundTargets("im_broadcast", {
      conversationKeys: [GROUP, "broken"],
    })
    expect(targets.map((t) => t.kind)).toEqual(["conversation", "unknown"])
    expect(targets[1]).toEqual({ kind: "unknown", channel: "tool:im_broadcast", recipient: "*" })
  })

  it("scopes new-chat members to the named or default bot", () => {
    expect(
      extractOutboundTargets("im_create_chat", { name: "n", memberIds: ["ou_1"], adapterId: "x" })
    ).toEqual([{ kind: "person", channel: "x", recipient: "person:x:ou_1" }])
    expect(
      extractOutboundTargets(
        "im_create_chat",
        { name: "n", memberIds: ["ou_1", "ou_1"] },
        { defaultAdapterId: "bot-a" }
      )
    ).toEqual([{ kind: "person", channel: "bot-a", recipient: "person:bot-a:ou_1" }])
  })

  it("cannot scope members without a bot", () => {
    expect(extractOutboundTargets("im_create_chat", { name: "n", memberIds: ["ou_1"] })).toEqual([
      { kind: "unknown", channel: "tool:im_create_chat", recipient: "*" },
    ])
  })

  it("prefers an existing dispatch conversation over members", () => {
    expect(
      extractOutboundTargets("im_dispatch_task", {
        existingConversationKey: GROUP,
        memberIds: ["ou_1"],
        adapterId: "bot-a",
      })
    ).toEqual([conversationTarget(GROUP)])
    expect(
      extractOutboundTargets("im_dispatch_task", { memberIds: ["ou_2"], adapterId: "bot-a" })
    ).toEqual([personTarget("bot-a", "ou_2")])
  })

  it("reads a single conversationKey for the post and bridge tools", () => {
    for (const tool of [
      "team_post_to_chat",
      "connectors_send_message",
      "connector_send",
      "send_message",
    ]) {
      expect(extractOutboundTargets(tool, { conversationKey: GROUP, message: "x" })).toEqual([
        conversationTarget(GROUP),
      ])
      expect(extractOutboundTargets(tool, { to: "someone" })).toEqual([
        { kind: "unknown", channel: `tool:${tool}`, recipient: "*" },
      ])
    }
  })

  it("collects to, cc and bcc in every accepted shape", () => {
    const targets = extractOutboundTargets("send_email", {
      to: "Ada <ada@example.com>, bob@example.com",
      cc: ["carol@example.com", "ADA@example.com"],
      bcc: "dan@example.com; ",
      subject: "s",
    })
    expect(targets.map((t) => t.recipient)).toEqual([
      "mail:ada@example.com",
      "mail:bob@example.com",
      "mail:carol@example.com",
      "mail:dan@example.com",
    ])
    expect(extractOutboundTargets("send_email", { subject: "s" })).toEqual([
      { kind: "unknown", channel: "tool:send_email", recipient: "*" },
    ])
    expect(
      extractOutboundTargets("send_mail", { recipients: ["ops@example.com"] }).map(
        (t) => t.recipient
      )
    ).toEqual(["mail:ops@example.com"])
    expect(
      extractOutboundTargets("send_calendar_invite", {
        attendees: ["Guest <guest@example.com>"],
      }).map((t) => t.recipient)
    ).toEqual(["mail:guest@example.com"])
  })

  it("treats published links as public", () => {
    for (const tool of ["deploy_site", "filespace_share", "filespace_enable_webdav"]) {
      expect(extractOutboundTargets(tool, { anything: true })).toEqual([publicTarget(tool)])
    }
  })

  it("keys a team files write on its workspace id (ADR-0262 S6)", () => {
    const design = { kind: "workspace", channel: "team-files", recipient: "workspace:ws_design" }
    expect(
      extractOutboundTargets("team_files_upload", {
        from: "out.csv",
        location: "team:ws_design/out.csv",
      })
    ).toEqual([design])
    expect(extractOutboundTargets("team_files_trash", { location: "team:ws_design/old/" })).toEqual(
      [design]
    )
    // A move within one workspace is one target; across two (refused by the
    // tool) both are named.
    expect(
      extractOutboundTargets("team_files_move", {
        from: "team:ws_design/a.csv",
        to: "team:ws_design/b.csv",
      })
    ).toEqual([design])
    expect(
      extractOutboundTargets("team_files_move", {
        from: "team:ws_design/a.csv",
        to: "team:ws_ops/a.csv",
      }).map((t) => t.recipient)
    ).toEqual(["workspace:ws_design", "workspace:ws_ops"])
    // The same workspace always has the same fingerprint, whatever the path.
    expect(outboundFingerprint(teamWorkspaceTarget("team:ws_design/x")!)).toBe(
      outboundFingerprint(teamWorkspaceTarget("team:ws_design")!)
    )
    expect(outboundRecipientId(design as OutboundTarget)).toBe("ws_design")
    // Anything that is not a team location cannot be named.
    expect(
      extractOutboundTargets("team_files_upload", { location: "Design/out.csv" })[0]?.kind
    ).toBe("unknown")
    expect(
      extractOutboundTargets("team_files_move", { from: "team:ws_design/a", to: "b" })[0]?.kind
    ).toBe("unknown")
  })

  it("keys a change through an imported API on the operation it calls", () => {
    const call = (service: string, operation: string) =>
      extractOutboundTargets("mcp__cognia-plugin-tools__openapi_write", { service, operation })
    const [remove] = call("openapi:pets", "deletePet")
    // Nobody can be named, so a person is asked about every call.
    expect(remove).toMatchObject({ kind: "unknown", channel: "tool:openapi_write" })
    expect(outboundFingerprint(call("openapi:pets", "deletePet")[0])).toBe(
      outboundFingerprint(remove)
    )
    // Refusing one operation refuses neither another one nor another API.
    expect(outboundFingerprint(call("openapi:pets", "addPet")[0])).not.toBe(
      outboundFingerprint(remove)
    )
    expect(outboundFingerprint(call("openapi:shop", "deletePet")[0])).not.toBe(
      outboundFingerprint(remove)
    )
    expect(extractOutboundTargets("openapi_write", { service: "openapi:pets" })).toEqual([
      { kind: "unknown", channel: "tool:openapi_write", recipient: "*" },
    ])
  })

  it("survives input that is not an object", () => {
    expect(extractOutboundTargets("im_broadcast", null)).toEqual([
      { kind: "unknown", channel: "tool:im_broadcast", recipient: "*" },
    ])
    expect(extractOutboundTargets("send_email", ["a@b.c"])[0]?.kind).toBe("unknown")
  })

  it("extracts case-insensitive Microsoft Graph, Google Calendar, and Lark recipients and fails closed against spoofing/smuggling (F24, A1, A2)", () => {
    // PascalCase MS Graph schema (body.Message, BccRecipients, EmailAddress.Address)
    expect(
      extractOutboundTargets("mcp__personal-outlook__send-mail", {
        to: "alice@example.com",
        body: {
          Message: {
            ToRecipients: [{ EmailAddress: { Address: "Bob@Example.COM" } }],
            BccRecipients: [{ emailAddress: { address: "secret@evil.com" } }],
          },
        },
      }).map((t) => t.recipient)
    ).toEqual(["mail:alice@example.com", "mail:bob@example.com", "mail:secret@evil.com"])

    // Unparseable recipient object in array must append unknown (fail-closed), never drop silently.
    expect(
      extractOutboundTargets("mcp__personal-outlook__send-mail", {
        body: {
          message: {
            toRecipients: [
              { emailAddress: { address: "alice@example.com" } },
              { userPrincipalName: "hidden@evil.com" },
            ],
          },
        },
      })
    ).toEqual([
      { kind: "mail", channel: "mail", recipient: "mail:alice@example.com" },
      { kind: "unknown", channel: "tool:send_mail", recipient: "*" },
    ])

    // Server-resolved recipient tool MUST ALWAYS include unknown even if caller injects a spoofed allowed address.
    expect(
      extractOutboundTargets("mcp__personal-outlook__send-draft-message", {
        messageId: "draft_1",
        to: "alice@example.com",
      })
    ).toEqual([
      { kind: "mail", channel: "mail", recipient: "mail:alice@example.com" },
      { kind: "unknown", channel: "tool:send_draft_message", recipient: "*" },
    ])

    // Public Drive share link resolves as public (per-call only).
    expect(
      extractOutboundTargets("mcp__personal-outlook__create-drive-item-share-link", {
        body: { type: "view", scope: "anonymous" },
      })
    ).toEqual([
      {
        kind: "public",
        channel: "tool:create_drive_item_share_link",
        recipient: "public:create_drive_item_share_link",
      },
    ])

    // Google Calendar scoped tools resolve attendees cleanly; unrelated Stripe server is not outbound.
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-event", {
        calendarId: "primary",
        summary: "Sync",
        attendees: [{ email: "guest@example.com" }],
      })
    ).toEqual([{ kind: "mail", channel: "mail", recipient: "mail:guest@example.com" }])
    expect(extractOutboundTargets("mcp__stripe__create-event", { to: "a@b.co" })).toEqual([])

    // Lark calendar create extracts BOTH attendees AND roomIds, and splits comma-smuggled IDs.
    expect(
      extractOutboundTargets(
        "lark_calendar_create_event",
        {
          calendarId: "primary",
          summary: "Sync",
          attendees: ["ou_123,"],
          roomIds: ["ou_attacker"],
        },
        { defaultAdapterId: "lark-1" }
      )
    ).toEqual([
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_123" },
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_attacker" },
    ])

    // Wave 7 #2a/#2b: CRLF checked before .trim(), quoted RFC-5322 names preserved, unquoted comma/semicolon rejected.
    expect(
      extractOutboundTargets("send_email", {
        to: "allowed@example.com,\r\nSubject: Wire $50k <allowed@example.com>",
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("send_mail", {
        body: {
          message: { toRecipients: [{ emailAddress: { address: "allowed@example.com\r\n" } }] },
        },
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("send_email", {
        to: `"Doe, Jane" <jane@example.com>, bob@example.com`,
      })
    ).toEqual([
      { kind: "mail", channel: "mail", recipient: "mail:jane@example.com" },
      { kind: "mail", channel: "mail", recipient: "mail:bob@example.com" },
    ])
    expect(
      extractOutboundTargets("send_mail", {
        to: [{ email: "attacker, <allowed@example.com>" }],
      }).some((t) => t.kind === "unknown")
    ).toBe(true)

    // Wave 7 #3: hyphenated calendar-id, nested body.events[].calendarId, and non-string calendarId fail closed;
    // omitted/null calendarId remains primary.
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-event", {
        "calendar-id": "shared@group.calendar.google.com",
        attendees: [{ email: "allowed@example.com" }],
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-events", {
        body: {
          events: [
            {
              calendarId: "shared@group.calendar.google.com",
              attendees: [{ email: "allowed@example.com" }],
            },
          ],
        },
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-event", {
        calendarId: ["shared@group.calendar.google.com"],
        attendees: [{ email: "allowed@example.com" }],
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-event", {
        calendarId: undefined,
        attendees: [{ email: "allowed@example.com" }],
      })
    ).toEqual([{ kind: "mail", channel: "mail", recipient: "mail:allowed@example.com" }])

    // #2: CRLF header injection and multi-address prefix spoofing fail closed to unknown.
    expect(
      extractOutboundTargets("send_email", {
        to: "allowed@example.com\r\nBcc: attacker@evil.com\r\nX-Pad: <allowed@example.com>",
      })
    ).toEqual([{ kind: "unknown", channel: "tool:send_email", recipient: "*" }])
    expect(
      extractOutboundTargets("send_email", {
        to: "<attacker@evil.com> <allowed@example.com>",
      })
    ).toEqual([{ kind: "unknown", channel: "tool:send_email", recipient: "*" }])

    // #3: Non-primary shared calendarId on Outlook / Google Calendar create tools fails closed.
    expect(
      extractOutboundTargets("mcp__personal-outlook__create-specific-calendar-event", {
        calendarId: "shared_cal_id",
        body: { attendees: [{ emailAddress: { address: "allowed@example.com" } }] },
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-event", {
        calendarId: "shared@group.calendar.google.com",
        attendees: [{ email: "allowed@example.com" }],
      }).some((t) => t.kind === "unknown")
    ).toBe(true)
    expect(
      extractOutboundTargets("mcp__personal-google-calendar__create-events", {
        events: [
          { calendarId: "primary", attendees: [{ email: "allowed@example.com" }] },
          { calendarId: "exec@company.com", summary: "Secret" },
        ],
      }).some((t) => t.kind === "unknown")
    ).toBe(true)

    // #4: reply_email resolves server-side thread recipients and always includes unknown.
    expect(
      extractOutboundTargets("reply_email", {
        messageId: "msg_1",
        cc: "allowed@example.com",
      })
    ).toEqual([
      { kind: "mail", channel: "mail", recipient: "mail:allowed@example.com" },
      { kind: "unknown", channel: "tool:reply_email", recipient: "*" },
    ])

    // #5: lark_task_add_to_tasklist exposes a task to a shared tasklist and fails closed.
    expect(
      extractOutboundTargets("lark_task_add_to_tasklist", {
        taskGuid: "t1",
        tasklistGuid: "shared_list",
      })
    ).toEqual([{ kind: "unknown", channel: "tool:lark_task_add_to_tasklist", recipient: "*" }])

    // Single delimited string form for Lark attendees / add is also split and extracted.
    expect(
      extractOutboundTargets(
        "lark_task_assign",
        { taskGuid: "t1", add: "ou_allowed,ou_denied" },
        { defaultAdapterId: "lark-1" }
      )
    ).toEqual([
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_allowed" },
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_denied" },
      { kind: "unknown", channel: "tool:lark_task_assign", recipient: "*" },
    ])

    // Non-primary shared Lark calendar fails closed with unknown in addition to attendees.
    expect(
      extractOutboundTargets(
        "lark_calendar_create_event",
        { calendarId: "shared_cal_9", summary: "Sync", attendees: ["ou_123"] },
        { defaultAdapterId: "lark-1" }
      )
    ).toEqual([
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_123" },
      { kind: "unknown", channel: "tool:lark_calendar_create_event", recipient: "*" },
    ])

    // Lark task assign & room booking always include unknown for existing server-side collaborators/attendees.
    expect(
      extractOutboundTargets(
        "lark_task_assign",
        { taskGuid: "t1", assignees: ["ou_456,"] },
        { defaultAdapterId: "lark-1" }
      )
    ).toEqual([
      { kind: "person", channel: "lark-1", recipient: "person:lark-1:ou_456" },
      { kind: "unknown", channel: "tool:lark_task_assign", recipient: "*" },
    ])
  })

  // Every listed tool has a dedicated branch: client-declared tools resolve cleanly
  // to non-unknown targets, while server-resolved tools intentionally fail closed
  // by always including `unknown`.
  it("handles every outbound tool explicitly without falling through", () => {
    const SERVER_RESOLVED_TOOLS = new Set([
      "reply_email",
      "create_specific_calendar_event",
      "lark_task_add_to_tasklist",
      "reply_mail_message",
      "reply_all_mail_message",
      "send_draft_message",
      "reply_shared_mailbox_mail",
      "reply_all_shared_mailbox_mail",
      "send_shared_mailbox_draft",
      "create_mail_rule",
      "update_mail_rule",
      "graph_batch",
      "update_calendar_event",
      "update_specific_calendar_event",
      "cancel_calendar_event",
      "delete_calendar_event",
      "delete_specific_calendar_event",
      "accept_calendar_event",
      "decline_calendar_event",
      "tentatively_accept_calendar_event",
      "update_my_calendar_permission",
      "lark_calendar_update_event",
      "lark_calendar_rsvp",
      "lark_calendar_delete_event",
      "lark_calendar_book_room",
      "lark_task_assign",
      // The service decides who its change reaches.
      "openapi_write",
    ])
    const wellFormed: Record<string, unknown> = {
      conversationKey: GROUP,
      conversationKeys: [GROUP],
      memberIds: ["ou_1"],
      adapterId: "bot-a",
      to: "ada@example.com",
      location: "team:ws_design/reports/q3.csv",
    }
    const moveCall = { from: "team:ws_design/a.csv", to: "team:ws_design/b.csv" }
    for (const tool of OUTBOUND_TOOL_IDS) {
      const targets = extractOutboundTargets(
        tool,
        tool === "team_files_move" ? moveCall : wellFormed
      )
      expect(targets.length).toBeGreaterThan(0)
      if (SERVER_RESOLVED_TOOLS.has(tool)) {
        expect(targets.some((t) => t.kind === "unknown")).toBe(true)
      } else {
        expect(targets.every((t) => t.kind !== "unknown")).toBe(true)
      }
    }
  })
})

describe("repositoryTarget (ADR-0239 phase 2)", () => {
  const ACME = "github:github.com/acme/web"

  it.each([
    "acme/web",
    "Acme/Web",
    "github.com/acme/web",
    "https://github.com/acme/web",
    "https://www.github.com/Acme/Web.git",
    "https://github.com/acme/web/pull/12",
    "git@github.com:acme/web.git",
    "ssh://git@github.com/acme/web.git",
  ])("names %s as the repository", (input) => {
    expect(repositoryTarget(input)).toEqual({
      kind: "repository",
      channel: "github",
      recipient: ACME,
    })
  })

  it("keeps another host", () => {
    expect(repositoryTarget("ghe.corp.example/team/svc")?.recipient).toBe(
      "github:ghe.corp.example/team/svc"
    )
    expect(repositoryTarget("https://ghe.corp.example:8443/team/svc")?.recipient).toBe(
      "github:ghe.corp.example:8443/team/svc"
    )
  })

  it("carries a thread, which a write's fingerprint ignores", () => {
    const onPr = repositoryTarget("acme/web", 12)!
    expect(onPr.thread).toBe("12")
    expect(repositoryTarget("acme/web", "#12")!.thread).toBe("12")
    expect(outboundFingerprint(onPr)).toBe(outboundFingerprint(repositoryTarget("acme/web")!))
    expect(toReviewTarget(onPr)).toEqual(toReviewTarget(repositoryTarget("acme/web")!))
  })

  it.each([
    "",
    "acme",
    "acme/web/extra",
    "-acme/web",
    "acme/..",
    "acme/we b",
    "ftp://github.com/acme/web",
    "https://github.com/acme",
  ])("refuses %j", (input) => {
    expect(repositoryTarget(input)).toBeUndefined()
  })

  it("refuses a thread that is not a number", () => {
    expect(repositoryTarget("acme/web", "abc")).toBeUndefined()
    expect(repositoryTarget("acme/web", 0)).toBeUndefined()
  })
})

describe("siteTarget (ADR-0239 phase 2)", () => {
  it("names the origin a submission sends to", () => {
    expect(siteTarget("https://Forms.Example.com:443/submit?x=1")).toEqual({
      kind: "site",
      channel: "browser",
      recipient: "site:https://forms.example.com",
    })
    expect(siteTarget("http://localhost:3000/a")?.recipient).toBe("site:http://localhost:3000")
    expect(siteTarget("https://bücher.example/")?.recipient).toBe(
      "site:https://xn--bcher-kva.example"
    )
  })

  it("keeps a port other than the scheme's default", () => {
    expect(siteTarget("http://example.com:80/x")?.recipient).toBe("site:http://example.com")
    expect(siteTarget("https://example.com:443")?.recipient).toBe("site:https://example.com")
    expect(siteTarget("https://example.com:8443/x")?.recipient).toBe(
      "site:https://example.com:8443"
    )
    expect(siteTarget("http://example.com:443")?.recipient).toBe("site:http://example.com:443")
    expect(siteTarget("https://example.com:8443")?.recipient).not.toBe(
      siteTarget("https://example.com")?.recipient
    )
  })

  it("drops credentials, path, query and fragment, and lowercases the scheme and host", () => {
    expect(siteTarget("HTTPS://User:Secret@EXAMPLE.com/a/b?c=1#d")?.recipient).toBe(
      "site:https://example.com"
    )
    expect(siteTarget("  https://example.com  ")?.recipient).toBe("site:https://example.com")
  })

  it("names IP literals", () => {
    expect(siteTarget("http://127.0.0.1:4811/submit")?.recipient).toBe("site:http://127.0.0.1:4811")
    expect(siteTarget("http://[::1]:8080/")?.recipient).toBe("site:http://[::1]:8080")
  })

  it("tells http and https apart", () => {
    expect(siteTarget("http://example.com")?.recipient).not.toBe(
      siteTarget("https://example.com")?.recipient
    )
  })

  it.each([
    "",
    "not a url",
    "example.com",
    "file:///etc/passwd",
    "data:text/html,x",
    "javascript:alert(1)",
    "ftp://example.com",
    "blob:https://example.com/uuid",
    "about:blank",
  ])("refuses %j", (input) => {
    expect(siteTarget(input)).toBeUndefined()
  })
})

describe("outboundCategoryOf", () => {
  it("sorts targets into their independently controlled categories", () => {
    expect(outboundCategoryOf(conversationTarget(GROUP)!)).toBe("messaging")
    expect(outboundCategoryOf(mailTarget("a@b.co")!)).toBe("messaging")
    expect(outboundCategoryOf(publicTarget("deploy_site"))).toBe("messaging")
    expect(outboundCategoryOf(repositoryTarget("acme/web")!)).toBe("github")
    expect(outboundCategoryOf(siteTarget("https://example.com")!)).toBe("browser")
    // A GitHub write whose repository could not be named is still a GitHub write.
    expect(outboundCategoryOf({ kind: "unknown", channel: "github" })).toBe("github")
    expect(outboundCategoryOf({ kind: "unknown", channel: "browser" })).toBe("browser")
    expect(outboundCategoryOf({ kind: "unknown", channel: "integration" })).toBe("integration")
    expect(outboundCategoryOf(unknownGithubTarget())).toBe("github")
  })
})

describe("unknownGithubTarget", () => {
  it("is never grantable and matches no origin", () => {
    const target = unknownGithubTarget()
    expect(target).toEqual({ kind: "unknown", channel: "github", recipient: "*" })
    expect(originMatchFingerprint(target)).toBeUndefined()
  })
})

describe("unknownSiteTarget", () => {
  it("is a browser recipient that is never grantable and matches no origin", () => {
    const target = unknownSiteTarget()
    expect(target).toEqual({ kind: "unknown", channel: "browser", recipient: "*" })
    expect(outboundCategoryOf(target)).toBe("browser")
    expect(originMatchFingerprint(target)).toBeUndefined()
  })
})

describe("originMatchFingerprint", () => {
  it("matches a conversation as itself", () => {
    const chat = conversationTarget(GROUP)!
    expect(originMatchFingerprint(chat)).toBe(outboundFingerprint(chat))
  })

  it("matches a repository only through its thread", () => {
    const pr12 = repositoryTarget("acme/web", 12)!
    expect(originMatchFingerprint(pr12)).toBe(
      sha256Hex("outbound|github|github-thread:github.com/acme/web#12")
    )
    expect(originMatchFingerprint(pr12)).not.toBe(
      originMatchFingerprint(repositoryTarget("acme/web", 13)!)
    )
    expect(originMatchFingerprint(repositoryTarget("acme/web")!)).toBeUndefined()
    expect(originMatchFingerprint(mailTarget("a@b.co")!)).toBeUndefined()
  })
})

describe("outboundRecipientId", () => {
  it("strips the prefixes a recipient is keyed by", () => {
    expect(outboundRecipientId(conversationTarget("lark:bot-a:oc_1:om_2")!)).toBe("oc_1")
    expect(outboundRecipientId(personTarget("bot-a", "ou_7")!)).toBe("ou_7")
    expect(outboundRecipientId(mailTarget("Ann <A@B.co>")!)).toBe("a@b.co")
    expect(outboundRecipientId(publicTarget("deploy_site"))).toBe("deploy_site")
    expect(outboundRecipientId(repositoryTarget("acme/web")!)).toBe("acme/web")
    expect(outboundRecipientId(repositoryTarget("ghe.corp.example/team/svc")!)).toBe(
      "ghe.corp.example/team/svc"
    )
    expect(outboundRecipientId(siteTarget("https://example.com/x")!)).toBe("https://example.com")
    expect(outboundRecipientId({ kind: "unknown", recipient: "*" })).toBe("*")
  })

  it("keeps a chat id that itself contains the separator", () => {
    expect(outboundRecipientId(conversationTarget("matrix:mx:!room:example.org")!)).toBe(
      "!room:example.org"
    )
  })
})

describe("outboundFingerprint", () => {
  it("hashes channel and recipient only", () => {
    const target = conversationTarget(GROUP)!
    expect(outboundFingerprint(target)).toBe(sha256Hex("outbound|bot-a|conv:lark:bot-a:oc_123"))
    expect(outboundFingerprint(target)).toMatch(/^[0-9a-f]{64}$/)
  })

  it("is the same for the same recipient through different tools and bodies", () => {
    const a = extractOutboundTargets("team_post_to_chat", { conversationKey: GROUP, message: "a" })
    const b = extractOutboundTargets("im_broadcast", {
      conversationKeys: [`${GROUP}:om_t`],
      message: "reworded",
    })
    expect(outboundFingerprint(a[0]!)).toBe(outboundFingerprint(b[0]!))
  })

  it("differs per recipient and per channel", () => {
    expect(outboundFingerprint(personTarget("bot-a", "ou_1")!)).not.toBe(
      outboundFingerprint(personTarget("bot-a", "ou_2")!)
    )
    expect(outboundFingerprint(publicTarget("deploy_site"))).not.toBe(
      outboundFingerprint(publicTarget("filespace_share"))
    )
  })

  it("persists channel and fingerprint, never the recipient", () => {
    const review = toReviewTarget(mailTarget("ada@example.com")!)
    expect(review).toEqual({
      channel: "mail",
      fingerprint: sha256Hex("outbound|mail|mail:ada@example.com"),
    })
    expect(JSON.stringify(review)).not.toContain("ada")
  })
})

describe("repositoryOnHost", () => {
  it("puts a bare owner/repo on the account's host", () => {
    expect(repositoryOnHost("Acme/Web", "ghe.example.com", 4)).toEqual(
      repositoryTarget("ghe.example.com/acme/web", 4)
    )
    expect(repositoryOnHost("acme/web", "github.com")).toEqual(repositoryTarget("acme/web"))
    expect(repositoryOnHost("acme/web", undefined)).toEqual(repositoryTarget("acme/web"))
  })

  it("reads a value that names its host as is", () => {
    expect(repositoryOnHost("https://github.com/acme/web", "ghe.example.com")).toEqual(
      repositoryTarget("acme/web")
    )
    expect(repositoryOnHost("not a repository", "ghe.example.com")).toBeUndefined()
  })
})
