import type { McpServer } from "@cognia/agent-config-types"
import { collectExternalRadarSignals, describeExternalRadarSource } from "./radar-signals"

const NOW = Date.UTC(2026, 10, 28, 9, 0, 0)

function makeMcpServer(id: string, name: string): McpServer {
  return {
    id,
    name,
    displayName: name,
    transport: "stdio",
    config: { command: "npx", args: [] },
    enabled: true,
    trust: { state: "trusted" },
    createdAt: 1,
    updatedAt: 1,
  } as unknown as McpServer
}

describe("collectExternalRadarSignals (F6)", () => {
  it("returns empty when no external sources are opted in or host is unavailable", async () => {
    const execLarkCli = jest.fn()
    const invokeMcpTool = jest.fn()
    expect(
      await collectExternalRadarSignals({
        enabledSources: { lark: false, gmail: false },
        now: NOW,
        deps: { execLarkCli, invokeMcpTool },
      })
    ).toEqual([])
    expect(
      await collectExternalRadarSignals({
        enabledSources: { lark: true },
        hostAvailable: false,
        now: NOW,
        deps: { execLarkCli, invokeMcpTool },
      })
    ).toEqual([])
    expect(execLarkCli).not.toHaveBeenCalled()
    expect(invokeMcpTool).not.toHaveBeenCalled()
  })

  it("collects Lark calendar conflicts + pending tasks, Gmail unread mail (PII-scrubbed), Google Calendar, and Outlook signals", async () => {
    const execLarkCli = jest.fn(async ({ args }: { args: readonly string[] }) => {
      if (args[0] === "calendar") {
        return {
          status: "ok" as const,
          adapterId: "lark-1",
          identity: "user" as const,
          data: {
            events: [
              {
                id: "ev1",
                summary: "Architecture sync",
                start: "2026-11-28T10:00:00Z",
                end: "2026-11-28T11:00:00Z",
              },
              {
                id: "ev2",
                summary: "Design review",
                start: "2026-11-28T10:30:00Z",
                end: "2026-11-28T11:30:00Z",
              },
            ],
          },
          stderr: "",
          durationMs: 10,
        }
      }
      return {
        status: "ok" as const,
        adapterId: "lark-1",
        identity: "user" as const,
        data: {
          items: [
            {
              guid: "t1",
              summary: "Finalize Q4 rollout checklist",
              due: "2026-11-27T18:00:00Z",
            },
          ],
        },
        stderr: "",
        durationMs: 10,
      }
    })

    const servers: Record<string, McpServer> = {
      gmail: makeMcpServer("srv-gmail", "personal-gmail"),
      "google-calendar": makeMcpServer("srv-gcal", "personal-google-calendar"),
      outlook: makeMcpServer("srv-outlook", "personal-outlook"),
    }

    const invokeMcpTool = jest.fn(async ({ toolName }: { toolName: string }) => {
      if (toolName === "search_emails") {
        return {
          serverId: "srv-gmail",
          toolName,
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                messages: [
                  {
                    id: "msg1",
                    subject: "Contract sign-off from alice@example.com needed today",
                    receivedAt: NOW - 60_000,
                  },
                ],
              }),
            },
          ],
        }
      }
      if (toolName === "list-events") {
        return {
          serverId: "srv-gcal",
          toolName,
          isError: false,
          content: [],
          structuredContent: {
            items: [
              {
                id: "gcal1",
                summary: "Quarterly planning",
                start: { dateTime: "2026-11-28T14:00:00Z" },
                end: { dateTime: "2026-11-28T15:00:00Z" },
              },
            ],
          },
        }
      }
      if (toolName === "list-todo-task-lists") {
        return {
          serverId: "srv-outlook",
          toolName,
          isError: false,
          content: [],
          structuredContent: {
            value: [{ id: "list-default", displayName: "Tasks" }],
          },
        }
      }
      if (toolName === "list-todo-tasks") {
        return {
          serverId: "srv-outlook",
          toolName,
          isError: false,
          content: [],
          structuredContent: {
            value: [{ id: "ot1", title: "Submit expense report" }],
          },
        }
      }
      return {
        serverId: "srv-outlook",
        toolName,
        isError: false,
        content: [],
        structuredContent: { value: [] },
      }
    })

    const items = await collectExternalRadarSignals({
      enabledSources: {
        lark: true,
        gmail: true,
        "google-calendar": true,
        outlook: true,
      },
      now: NOW,
      deps: {
        execLarkCli,
        findMcpServer: async (id) => servers[id],
        invokeMcpTool,
      },
    })

    expect(items.every((item) => item.source === "external")).toBe(true)
    // Overlapping Lark calendar events are marked as conflicts
    expect(items.filter((i) => i.kind === "external-calendar-conflict")).toHaveLength(2)
    // Overdue Lark task detected
    expect(items.find((i) => i.id.startsWith("ext:lark:task:"))?.text).toContain(
      "Overdue external task"
    )
    // Gmail unread subject is scrubbed so raw email address never leaks
    const gmailItem = items.find((i) => i.id.startsWith("ext:gmail:email:"))
    expect(gmailItem).toBeDefined()
    expect(gmailItem?.text).toContain("Contract sign-off")
    expect(gmailItem?.text).not.toContain("alice@example.com")
    // Google Calendar + Outlook task included
    expect(items.find((i) => i.id.startsWith("ext:google-calendar:calendar:"))?.text).toContain(
      "Quarterly planning"
    )
    expect(items.find((i) => i.id.startsWith("ext:outlook:task:"))?.text).toContain(
      "Submit expense report"
    )
  })

  it("fails soft on an offline source without blocking other enabled sources, and respects AbortSignal", async () => {
    const items = await collectExternalRadarSignals({
      enabledSources: { gmail: true, "google-calendar": true },
      now: NOW,
      deps: {
        findMcpServer: async (id) =>
          id === "gmail"
            ? makeMcpServer("srv-gmail", "personal-gmail")
            : makeMcpServer("srv-gcal", "personal-google-calendar"),
        invokeMcpTool: async ({ toolName }) => {
          if (toolName === "search_emails") throw new Error("HTTP 401 token expired")
          return {
            serverId: "srv-gcal",
            toolName,
            isError: false,
            content: [],
            structuredContent: {
              items: [{ id: "ok1", summary: "Standup", start: "2026-11-28T10:00:00Z" }],
            },
          }
        },
      },
    })
    expect(items).toHaveLength(1)
    expect(items[0].id).toMatch(/^ext:google-calendar:calendar:[0-9a-f]{16}$/)
    expect(items[0].text).toContain("Standup")

    const controller = new AbortController()
    controller.abort("cancelled")
    await expect(
      collectExternalRadarSignals({
        enabledSources: { lark: true },
        now: NOW,
        signal: controller.signal,
      })
    ).rejects.toThrow("cancelled")
  })

  it("resolves server-advertised underscore tool names from capability cache and retries separator variants (F6/F7)", async () => {
    const gcalServer = makeMcpServer("srv-gcal-u", "personal-google-calendar")
    const called: string[] = []
    const items = await collectExternalRadarSignals({
      enabledSources: { "google-calendar": true },
      now: NOW,
      deps: {
        findMcpServer: async () => gcalServer,
        listCachedTools: async () => ["list_events"],
        invokeMcpTool: async ({ toolName }) => {
          called.push(toolName)
          if (toolName !== "list_events") {
            return {
              serverId: gcalServer.id,
              toolName,
              isError: true,
              content: [{ type: "text", text: "Unknown tool" }],
            }
          }
          return {
            serverId: gcalServer.id,
            toolName,
            isError: false,
            content: [],
            structuredContent: {
              items: [{ id: "u1", summary: "Board sync", start: "2026-11-28T14:00:00Z" }],
            },
          }
        },
      },
    })
    expect(called).toEqual(["list_events"])
    expect(items).toHaveLength(1)
    expect(items[0].text).toContain("Board sync")

    // Uncached fallback: first call gets unknown-tool error, retries underscore variant automatically.
    const uncachedCalls: string[] = []
    const fallbackItems = await collectExternalRadarSignals({
      enabledSources: { "google-calendar": true },
      now: NOW,
      deps: {
        findMcpServer: async () => gcalServer,
        listCachedTools: async () => [],
        invokeMcpTool: async ({ toolName }) => {
          uncachedCalls.push(toolName)
          if (toolName === "list_events") {
            return {
              serverId: gcalServer.id,
              toolName,
              isError: false,
              content: [],
              structuredContent: {
                items: [{ id: "u2", summary: "Fallback sync", start: "2026-11-28T15:00:00Z" }],
              },
            }
          }
          return {
            serverId: gcalServer.id,
            toolName,
            isError: true,
            content: [{ type: "text", text: "Unknown tool: list-events" }],
          }
        },
      },
    })
    expect(uncachedCalls).toEqual(["list-events", "list_events"])
    expect(fallbackItems).toHaveLength(1)
    expect(fallbackItems[0].text).toContain("Fallback sync")
  })

  it("uses get-calendar-view and passes todoTaskListId to list-todo-tasks for Outlook (F25)", async () => {
    const outlookServer = makeMcpServer("srv-outlook-v2", "personal-outlook")
    const calls: Array<{ toolName: string; args?: Record<string, unknown> }> = []
    const items = await collectExternalRadarSignals({
      enabledSources: { outlook: true },
      now: NOW,
      deps: {
        findMcpServer: async () => outlookServer,
        listCachedTools: async () => [
          "get-calendar-view",
          "list-mail-messages",
          "list-todo-task-lists",
          "list-todo-tasks",
        ],
        invokeMcpTool: async ({ toolName, args }) => {
          calls.push({ toolName, args })
          if (toolName === "get-calendar-view") {
            return {
              serverId: outlookServer.id,
              toolName,
              isError: false,
              content: [],
              structuredContent: {
                value: [
                  {
                    id: "oc1",
                    subject: "Recurring standup",
                    start: { dateTime: "2026-11-28T10:00:00Z" },
                  },
                ],
              },
            }
          }
          if (toolName === "list-todo-task-lists") {
            return {
              serverId: outlookServer.id,
              toolName,
              isError: false,
              content: [],
              structuredContent: { value: [{ id: "tl-42", displayName: "Work" }] },
            }
          }
          if (toolName === "list-todo-tasks") {
            expect(args?.todoTaskListId).toBe("tl-42")
            return {
              serverId: outlookServer.id,
              toolName,
              isError: false,
              content: [],
              structuredContent: { value: [{ id: "ot-42", title: "Review Q4 budget" }] },
            }
          }
          return {
            serverId: outlookServer.id,
            toolName,
            isError: false,
            content: [],
            structuredContent: { value: [] },
          }
        },
      },
    })
    expect(calls.some((c) => c.toolName === "get-calendar-view")).toBe(true)
    expect(
      calls.some((c) => c.toolName === "list-todo-tasks" && c.args?.todoTaskListId === "tl-42")
    ).toBe(true)
    expect(items).toHaveLength(2)
    expect(items[0].text).toContain("Recurring standup")
    expect(items[1].text).toContain("Review Q4 budget")
  })

  it("describes persisted external references without storing message bodies (B1)", () => {
    expect(describeExternalRadarSource("ext:gmail:email:msg1")).toContain("Gmail unread email")
    expect(describeExternalRadarSource("ext:lark:calendar:ev1")).toContain("Lark calendar event")
    expect(describeExternalRadarSource("invalid-ref")).toBeNull()
  })

  it("parses plain-text Gmail search_emails, formats GCal RFC3339 without ms, scrubs phones/paths, hashes messageId, and falls back Outlook calendar on cold cache (A3, A4, B5)", async () => {
    const gcalArgsSeen: Array<Record<string, unknown> | undefined> = []
    const outlookCalls: string[] = []
    const servers: Record<string, McpServer> = {
      gmail: makeMcpServer("srv-gm", "personal-gmail"),
      "google-calendar": makeMcpServer("srv-gc", "personal-google-calendar"),
      outlook: makeMcpServer("srv-ol", "personal-outlook"),
    }
    const items = await collectExternalRadarSignals({
      enabledSources: { gmail: true, "google-calendar": true, outlook: true },
      now: NOW,
      deps: {
        findMcpServer: async (id) => servers[id],
        listCachedTools: async () => [],
        invokeMcpTool: async ({ toolName, args }) => {
          if (toolName === "search_emails") {
            return {
              serverId: "srv-gm",
              toolName,
              isError: false,
              content: [
                {
                  type: "text",
                  text: "ID: <secret@corp.internal>\nSubject: Call 13812345678 about ~/.ssh/id_rsa_prod\nFrom: boss@corp.internal\nDate: 2026-11-28T08:00:00Z\n",
                },
              ],
            }
          }
          if (toolName === "list-events") {
            gcalArgsSeen.push(args)
            return {
              serverId: "srv-gc",
              toolName,
              isError: false,
              content: [],
              structuredContent: { items: [] },
            }
          }
          outlookCalls.push(toolName)
          if (toolName === "get-calendar-view" || toolName === "get_calendar_view") {
            return {
              serverId: "srv-ol",
              toolName,
              isError: true,
              content: [{ type: "text", text: "Unknown tool" }],
            }
          }
          if (toolName === "list-calendar-events") {
            return {
              serverId: "srv-ol",
              toolName,
              isError: false,
              content: [],
              structuredContent: {
                value: [
                  {
                    id: "o-fb",
                    subject: "Fallback review",
                    start: { dateTime: "2026-11-28T11:00:00Z" },
                  },
                ],
              },
            }
          }
          return {
            serverId: "srv-ol",
            toolName,
            isError: false,
            content: [],
            structuredContent: { value: [] },
          }
        },
      },
    })

    // Google Calendar timestamps have NO milliseconds (upstream Zod regex requirement).
    expect(gcalArgsSeen[0]?.timeMin).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(gcalArgsSeen[0]?.timeMax).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)

    // Gmail plain-text output parsed, phone + credential path redacted, raw messageId hashed!
    const gmailItem = items.find((i) => i.id.startsWith("ext:gmail:email:"))
    expect(gmailItem).toBeDefined()
    expect(gmailItem?.id).not.toContain("corp.internal")
    expect(gmailItem?.text).not.toContain("13812345678")
    expect(gmailItem?.text).not.toContain("~/.ssh/id_rsa_prod")

    // Outlook cold cache fell back from get-calendar-view -> list-calendar-events!
    expect(outlookCalls).toContain("list-calendar-events")
    expect(items.some((i) => i.text.includes("Fallback review"))).toBe(true)
  })
})
