import type { McpServer } from "@cognia/agent-config-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { collectExternalRadarSignals, parseExternalRadarSource } from "./radar-signals"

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
  it("reads nothing, and reports on nothing, when no source is opted in", async () => {
    const execLarkCli = jest.fn()
    const invokeMcpTool = jest.fn()
    expect(
      await collectExternalRadarSignals({
        enabledSources: { lark: false, gmail: false },
        now: NOW,
        deps: { execLarkCli, invokeMcpTool },
      })
    ).toEqual({ items: [], sources: [] })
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

    const { items } = await collectExternalRadarSignals({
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
    const { items } = await collectExternalRadarSignals({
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
    const { items } = await collectExternalRadarSignals({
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
    const { items: fallbackItems } = await collectExternalRadarSignals({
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
    const { items } = await collectExternalRadarSignals({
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

  it("names the service and kind behind a stored reference, and nothing of its content (B1)", () => {
    expect(parseExternalRadarSource("ext:gmail:email:msg1")).toEqual({
      sourceId: "gmail",
      kind: "email",
    })
    expect(parseExternalRadarSource("ext:lark:calendar:ev1")).toEqual({
      sourceId: "lark",
      kind: "calendar",
    })
    expect(parseExternalRadarSource("ext:other:email:x")).toBeNull()
    expect(parseExternalRadarSource("ext:gmail:body:x")).toBeNull()
    expect(parseExternalRadarSource("invalid-ref")).toBeNull()
  })

  it("parses plain-text Gmail search_emails, formats GCal RFC3339 without ms, scrubs phones/paths, hashes messageId, and falls back Outlook calendar on cold cache (A3, A4, B5)", async () => {
    const gcalArgsSeen: Array<Record<string, unknown> | undefined> = []
    const outlookCalls: string[] = []
    const servers: Record<string, McpServer> = {
      gmail: makeMcpServer("srv-gm", "personal-gmail"),
      "google-calendar": makeMcpServer("srv-gc", "personal-google-calendar"),
      outlook: makeMcpServer("srv-ol", "personal-outlook"),
    }
    const { items } = await collectExternalRadarSignals({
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

describe("what a source gave, and what it did not (R03-R07)", () => {
  const ok = (structuredContent: unknown) => ({
    serverId: "srv",
    toolName: "t",
    isError: false,
    content: [],
    structuredContent,
  })
  const gcalEvents = (events: unknown[]) => ({
    findMcpServer: async () => makeMcpServer("srv", "personal-google-calendar"),
    listCachedTools: async () => ["list-events"],
    invokeMcpTool: async () => ok({ events }),
  })
  const at = (hour: number, minute = 0) => ({
    dateTime: new Date(Date.UTC(2026, 10, 28, hour, minute)).toISOString(),
  })

  it("finds a conflict between two services, with both ends of the meeting", async () => {
    const execLarkCli = jest.fn(async ({ args }: { args: readonly string[] }) => ({
      status: "ok" as const,
      adapterId: "a",
      identity: "user" as const,
      data:
        args[0] === "calendar"
          ? [
              {
                event_id: "l1",
                summary: "Lark review",
                start_time: { datetime: "2026-11-28T18:00:00+08:00" },
                end_time: { datetime: "2026-11-28T20:00:00+08:00" },
              },
            ]
          : [],
      stderr: "",
      durationMs: 1,
    }))
    const { items } = await collectExternalRadarSignals({
      enabledSources: { lark: true, "google-calendar": true },
      now: NOW,
      timeZone: "Asia/Shanghai",
      deps: {
        ...gcalEvents([{ id: "g1", summary: "Board call", start: at(11), end: at(13) }]),
        execLarkCli,
      },
    })
    expect(items.map((item) => item.kind)).toEqual([
      "external-calendar-conflict",
      "external-calendar-conflict",
    ])
    expect(items[0].text).toBe(
      "Calendar conflict (Lark): Lark review at 2026-11-28 18:00-20:00, overlaps Board call (2026-11-28 19:00-21:00)"
    )
    // The CLI answers for today alone unless it is given both ends.
    const agenda = execLarkCli.mock.calls.find(([call]) => call.args[0] === "calendar")![0].args
    expect(agenda).toEqual([
      "calendar",
      "+agenda",
      "--start",
      "2026-11-28T09:00:00Z",
      "--end",
      "2026-11-30T09:00:00Z",
    ])
  })

  // G03: a report is made for what is new, and the time of an item alone is not.
  it("gives a meeting the same state until its name, its time or its conflicts change", async () => {
    const read = async (events: unknown[], now = NOW) =>
      (
        await collectExternalRadarSignals({
          enabledSources: { "google-calendar": true },
          now,
          timeZone: "Asia/Shanghai",
          deps: gcalEvents(events as never),
        })
      ).items.map((item) => item.rev)
    const call = { id: "g1", summary: "Board call", start: at(11), end: at(13) }
    const [before] = await read([call])
    expect(before).toEqual(expect.any(String))
    expect(await read([call], NOW + 60_000)).toEqual([before])
    expect(await read([{ ...call, summary: "Renamed" }])).not.toEqual([before])
    expect(await read([{ ...call, end: at(14) }])).not.toEqual([before])
    const other = { id: "g2", summary: "Clash", start: at(12), end: at(14) }
    expect((await read([call, other]))[0]).not.toBe(before)
  })

  it("looks for conflicts in everything it read, then cuts the list and says by how much", async () => {
    const events = Array.from({ length: 14 }, (_, i) => ({
      id: `e${i}`,
      summary: `Meeting ${i}`,
      start: at(10 + i),
      end: at(10 + i, i === 12 ? 90 : 30),
    }))
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { "google-calendar": true },
      now: NOW,
      deps: gcalEvents(events),
    })
    expect(items).toHaveLength(12)
    expect(
      items.filter((item) => item.kind === "external-calendar-conflict").map((item) => item.text)
    ).toEqual([expect.stringContaining("Meeting 12"), expect.stringContaining("Meeting 13")])
    expect(sources).toEqual([{ source: "google-calendar", status: "partial", omitted: 2 }])
  })

  it("does not call a cancelled, declined or free event a conflict", async () => {
    const span = { start: at(10), end: at(11) }
    const { items } = await collectExternalRadarSignals({
      enabledSources: { "google-calendar": true },
      now: NOW,
      deps: gcalEvents([
        { id: "real", summary: "Real", ...span },
        { id: "gone", summary: "Cancelled", status: "cancelled", ...span },
        { id: "free", summary: "Office hours", transparency: "transparent", ...span },
        {
          id: "no",
          summary: "Declined",
          attendees: [{ self: true, responseStatus: "declined" }],
          ...span,
        },
      ]),
    })
    expect(items.map((item) => [item.kind, item.text])).toEqual([
      ["external-calendar", expect.stringContaining("Real")],
      ["external-calendar", expect.stringContaining("Office hours")],
    ])
  })

  it("tells an empty source from one that failed, timed out, or is not connected", async () => {
    const read = (deps: Parameters<typeof collectExternalRadarSignals>[0] & object) =>
      collectExternalRadarSignals({
        enabledSources: { "google-calendar": true },
        now: NOW,
        ...deps,
      }).then(({ items, sources }) => [items.length, sources])

    expect(await read({ deps: gcalEvents([]) })).toEqual([
      0,
      [{ source: "google-calendar", status: "ok" }],
    ])
    expect(
      await read({
        deps: {
          ...gcalEvents([]),
          invokeMcpTool: async () => ({ ...ok(undefined), isError: true }),
        },
      })
    ).toEqual([0, [{ source: "google-calendar", status: "unavailable", reason: "failed" }]])
    // An answer in a shape nobody here knows is not an empty calendar either.
    expect(
      await read({
        deps: {
          ...gcalEvents([]),
          invokeMcpTool: async () => ({
            serverId: "srv",
            toolName: "t",
            isError: false,
            content: [{ type: "text", text: "Token expired, please sign in again" }],
          }),
        },
      })
    ).toEqual([0, [{ source: "google-calendar", status: "unavailable", reason: "sign-in" }]])
    expect(
      await read({
        timeoutMs: 5,
        deps: {
          ...gcalEvents([]),
          invokeMcpTool: ({ signal }) =>
            new Promise((_, reject) =>
              signal?.addEventListener("abort", () => reject(new Error("aborted")))
            ),
        },
      })
    ).toEqual([0, [{ source: "google-calendar", status: "unavailable", reason: "timeout" }]])
    expect(
      await read({ deps: { ...gcalEvents([]), findMcpServer: async () => undefined } })
    ).toEqual([0, [{ source: "google-calendar", status: "unavailable", reason: "not-connected" }]])
  })

  it("reports a source that was read only in part", async () => {
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { outlook: true },
      now: NOW,
      deps: {
        findMcpServer: async () => makeMcpServer("srv", "personal-outlook"),
        listCachedTools: async () => ["get-calendar-view"],
        invokeMcpTool: async ({ toolName }) =>
          toolName === "list-mail-messages"
            ? { ...ok(undefined), isError: true }
            : ok({
                value:
                  toolName === "get-calendar-view"
                    ? [{ id: "o1", subject: "Sync", start: at(10), end: at(11) }]
                    : [],
              }),
      },
    })
    expect(items).toHaveLength(1)
    expect(sources).toEqual([{ source: "outlook", status: "partial", reason: "failed" }])
  })

  // E03
  it("reads a few task lists at a time, and no more than it asked for", async () => {
    let running = 0
    let most = 0
    const asked: unknown[] = []
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { outlook: true },
      now: NOW,
      deps: {
        findMcpServer: async () => makeMcpServer("srv", "personal-outlook"),
        listCachedTools: async () => ["get-calendar-view"],
        invokeMcpTool: async ({ toolName, args }) => {
          if (toolName === "list-todo-task-lists") {
            return ok({ value: Array.from({ length: 23 }, (_, i) => ({ id: `l${i}` })) })
          }
          if (toolName !== "list-todo-tasks") return ok({ value: [] })
          asked.push(args?.todoTaskListId)
          most = Math.max(most, ++running)
          await new Promise((resolve) => setTimeout(resolve, 1))
          running -= 1
          return ok({
            value: args?.todoTaskListId === "l0" ? [{ id: "t", title: "Pay the bill" }] : [],
          })
        },
      },
    })
    expect(most).toBe(4)
    expect(asked).toEqual(Array.from({ length: 20 }, (_, i) => `l${i}`))
    expect(items).toHaveLength(1)
    expect(sources).toEqual([{ source: "outlook", status: "partial", reason: "truncated" }])
  })

  it("keeps the lists it read when the time is up, and says that some are missing", async () => {
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { outlook: true },
      now: NOW,
      timeoutMs: 40,
      deps: {
        findMcpServer: async () => makeMcpServer("srv", "personal-outlook"),
        listCachedTools: async () => ["get-calendar-view"],
        invokeMcpTool: async ({ toolName, args }) => {
          if (toolName === "list-todo-task-lists") {
            return ok({ value: Array.from({ length: 9 }, (_, i) => ({ id: `l${i}` })) })
          }
          if (args?.todoTaskListId === "l0") return ok({ value: [{ id: "t", title: "Pay" }] })
          return toolName === "list-todo-tasks" ? new Promise(() => {}) : ok({ value: [] })
        },
      },
    })
    expect(items.map(({ text }) => text)).toEqual([expect.stringContaining("Pay")])
    expect(sources).toEqual([{ source: "outlook", status: "partial", reason: "timeout" }])
  })

  const larkAnswers =
    (agenda: unknown, tasks: unknown) =>
    async ({ args }: { args: readonly string[] }) => ({
      status: "ok" as const,
      adapterId: "a",
      identity: "user" as const,
      data: args[0] === "calendar" ? agenda : tasks,
      stderr: "",
      durationMs: 1,
    })
  // E04: each call had the whole time to itself, and one that ignored it had no end.
  it("gives a source one deadline, and leaves out what answers after it", async () => {
    const given: { timeoutMs?: number; signal?: AbortSignal }[] = []
    const answer = larkAnswers([{ event_id: "e", summary: "Sync", start_time: at(10) }], [])
    const started = Date.now()
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { lark: true },
      now: NOW,
      timeoutMs: 30,
      deps: {
        execLarkCli: (async (input: { args: readonly string[]; signal: AbortSignal }) => {
          given.push(input)
          await new Promise((resolve) =>
            setTimeout(resolve, input.args[0] === "calendar" ? 0 : 1_000)
          )
          return answer(input)
        }) as never,
      },
    })
    expect(Date.now() - started).toBeLessThan(500)
    expect(items).toHaveLength(1)
    expect(sources).toEqual([{ source: "lark", status: "partial", reason: "timeout" }])
    expect(given.every(({ timeoutMs }) => timeoutMs! <= 30)).toBe(true)
    // What still ran was told to stop.
    expect(given[1].signal?.aborted).toBe(true)
  })

  it("does not wait for a server that cannot even be looked up in time", async () => {
    const { sources } = await collectExternalRadarSignals({
      enabledSources: { gmail: true },
      now: NOW,
      timeoutMs: 5,
      deps: { findMcpServer: () => new Promise(() => {}) },
    })
    expect(sources).toEqual([{ source: "gmail", status: "unavailable", reason: "timeout" }])
  })

  const readLark = async (execLarkCli: unknown) =>
    (
      await collectExternalRadarSignals({
        enabledSources: { lark: true },
        now: NOW,
        deps: { execLarkCli: execLarkCli as never },
      })
    ).sources

  // B05, B06
  it("believes Lark that nothing is there only from its own whole answer", async () => {
    const nothing = { ok: true, data: [] }
    const noTasks = { ok: true, data: { items: null, has_more: false } }
    expect(await readLark(larkAnswers(nothing, noTasks))).toEqual([
      { source: "lark", status: "ok" },
    ])
    expect(await readLark(larkAnswers("Update available: 1.1.0", noTasks))).toEqual([
      { source: "lark", status: "partial", reason: "failed" },
    ])
    expect(
      await readLark(larkAnswers(nothing, { ok: true, data: { items: [], has_more: true } }))
    ).toEqual([{ source: "lark", status: "partial", reason: "truncated" }])
  })

  // B04: a login nobody let this run use is not one that expired.
  it("passes on who it reads for, and tells a refused login from a missing one", async () => {
    const execLarkCli = jest.fn(async () => ({
      status: "error" as const,
      reason: "auth_unavailable" as const,
      authReason: "personal_access_refused" as const,
      message: "refused",
    }))
    const credentialContext: PersonalCredentialContext = {
      localAuthorization: LOCAL_PERSON_RUN,
    }
    const { sources } = await collectExternalRadarSignals({
      enabledSources: { lark: true },
      now: NOW,
      credentialContext,
      deps: { execLarkCli },
    })
    expect(execLarkCli).toHaveBeenCalledWith(expect.objectContaining({ credentialContext }))
    expect(sources).toEqual([{ source: "lark", status: "unavailable", reason: "not-allowed" }])

    const why = async (error: object) =>
      (await readLark(async () => ({ status: "error", message: "", ...error })))[0].reason
    expect(await why({ reason: "auth_unavailable", authReason: "user_not_authorized" })).toBe(
      "sign-in"
    )
    expect(await why({ reason: "auth_unavailable", authReason: "adapter_disabled" })).toBe(
      "not-connected"
    )
    expect(await why({ reason: "timeout" })).toBe("timeout")
    expect(await why({ reason: "non_zero_exit", stderr: "missing scope" })).toBe("sign-in")
  })

  it("names the rule or the login that keeps a tool from answering", async () => {
    const why = async (error: Error) => {
      const invokeMcpTool = jest.fn(async () => Promise.reject(error))
      const { sources } = await collectExternalRadarSignals({
        enabledSources: { "google-calendar": true },
        now: NOW,
        credentialContext: { executionRunId: "run" },
        deps: { ...gcalEvents([]), invokeMcpTool },
      })
      expect(invokeMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({ credentialContext: { executionRunId: "run" } })
      )
      return sources[0].reason
    }
    expect(await why(new Error("MCP execution deny: tool list-events is denied"))).toBe(
      "not-allowed"
    )
    expect(
      await why(
        new PersonalCredentialRefusedError({
          ok: false,
          source: "mcp-oauth",
          reason: "missing-identity",
        })
      )
    ).toBe("not-allowed")
    expect(await why(new Error("HTTP 401 unauthorized"))).toBe("sign-in")
  })

  const mails = (...blocks: string[]) => ({
    findMcpServer: async () => makeMcpServer("srv", "personal-gmail"),
    listCachedTools: async () => ["search_emails"],
    invokeMcpTool: async () => ({
      ...ok(undefined),
      content: blocks.map((text) => ({ type: "text", text })),
    }),
  })
  const mail = (id: number) => `ID: m${id}\nSubject: Receipt ${id}\nFrom: shop\nDate: 2026-11-28`
  const readMail = (deps: ReturnType<typeof mails>) =>
    collectExternalRadarSignals({ enabledSources: { gmail: true }, now: NOW, deps })

  // B10: a receipt nobody opened used to be a reply that was owed.
  it("says of unread mail that it is unread, from every block of the answer", async () => {
    const { items, sources } = await readMail(mails(`${mail(1)}\n\n${mail(2)}`, mail(3)))
    expect(items.map((item) => item.text)).toEqual([
      "Unread email (Gmail): Receipt 1",
      "Unread email (Gmail): Receipt 2",
      "Unread email (Gmail): Receipt 3",
    ])
    expect(sources).toEqual([{ source: "gmail", status: "ok" }])
  })

  it("knows an empty inbox from an error the server wrote as text", async () => {
    expect((await readMail(mails(""))).sources).toEqual([{ source: "gmail", status: "ok" }])
    expect((await readMail(mails("Error: invalid_grant"))).sources).toEqual([
      { source: "gmail", status: "unavailable", reason: "sign-in" },
    ])
  })

  it("says when all it left out is unread mail", async () => {
    const many = Array.from({ length: 20 }, (_, i) => mail(i)).join("\n\n")
    expect((await readMail(mails(many))).sources).toEqual([
      { source: "gmail", status: "partial", reason: "truncated", omitted: 12, onlyMail: true },
    ])
  })

  it("does not take rows without a time for a calendar", async () => {
    const { items, sources } = await collectExternalRadarSignals({
      enabledSources: { "google-calendar": true },
      now: NOW,
      deps: gcalEvents([{ name: "Work" }, { id: "g", start: at(10), end: at(11) }]),
    })
    expect(items.map((item) => item.text)).toEqual([
      expect.stringContaining("Untitled event at 2026-11-28"),
    ])
    expect(sources).toEqual([{ source: "google-calendar", status: "partial", reason: "truncated" }])
  })

  // B11
  it("counts a task overdue from the end of its day where the person is", async () => {
    const tasks = {
      ok: true,
      data: { items: [{ guid: "t", summary: "Report", due: "2026-11-28" }] },
    }
    const label = async (timeZone: string) => {
      const { items } = await collectExternalRadarSignals({
        enabledSources: { lark: true },
        now: Date.UTC(2026, 10, 28, 17),
        timeZone,
        deps: { execLarkCli: larkAnswers({ ok: true, data: [] }, tasks) as never },
      })
      return items[0].text
    }
    expect(await label("Asia/Shanghai")).toContain("Overdue external task")
    expect(await label("America/New_York")).toContain("Pending external task")
  })
})
