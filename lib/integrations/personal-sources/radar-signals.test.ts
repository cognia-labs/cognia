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
    expect(items.find((i) => i.id === "ext:lark:task:t1")?.text).toContain("Overdue external task")
    // Gmail unread subject is scrubbed so raw email address never leaks
    const gmailItem = items.find((i) => i.id === "ext:gmail:email:msg1")
    expect(gmailItem).toBeDefined()
    expect(gmailItem?.text).toContain("Contract sign-off")
    expect(gmailItem?.text).not.toContain("alice@example.com")
    // Google Calendar + Outlook task included
    expect(items.find((i) => i.id === "ext:google-calendar:calendar:gcal1")).toBeDefined()
    expect(items.find((i) => i.id === "ext:outlook:task:ot1")).toBeDefined()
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
    expect(items.map((i) => i.id)).toEqual(["ext:google-calendar:calendar:ok1"])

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

  it("describes persisted external references without storing message bodies (B1)", () => {
    expect(describeExternalRadarSource("ext:gmail:email:msg1")).toContain("Gmail unread email")
    expect(describeExternalRadarSource("ext:lark:calendar:ev1")).toContain("Lark calendar event")
    expect(describeExternalRadarSource("invalid-ref")).toBeNull()
  })
})
