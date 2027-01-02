/** @jest-environment jsdom */
import type { UIMessage } from "ai"

import { resolveRealtimeToolVerdict } from "./approval"
import { buildLiveVoiceRuntimeBindings, type LiveVoiceRuntimeBindings } from "./runtime-bindings"

jest.mock("@/lib/execution/personal-visibility", () => ({
  prepareOwnerHistory: async (messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [{ kind: "local-person" }])
  },
}))

const LIMITS = { turnLimit: 12, characterLimit: 16_000 }

function history(): UIMessage[] {
  return [
    { id: "m1", role: "user", parts: [{ type: "text", text: "who won" }] },
    { id: "m2", role: "assistant", parts: [{ type: "text", text: "the badgers" }] },
  ] as unknown as UIMessage[]
}

const TASK_TOOLS = ["start_task", "check_tasks", "tell_task", "stop_task"]
/** What is offered beside the call's own task tools. */
const others = ({ tools }: LiveVoiceRuntimeBindings) =>
  (tools ?? []).filter((tool) => !TASK_TOOLS.includes(tool.name))

function deps(overrides: Record<string, unknown> = {}) {
  return {
    listMessages: jest.fn(async () => history()),
    listReadTools: jest.fn(async () => [
      { name: "search_notes", description: "search", jsonSchema: {}, pluginId: "notes" },
    ]),
    runReadTool: jest.fn(async () => ({ result: null })),
    runTaskTool: jest.fn(async () => ({ result: { status: "started" } })),
    decideHandOver: jest.fn(async () => ({ calls: [] })),
    getSession: jest.fn(async () => undefined),
    ...overrides,
  }
}

function options(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "s1",
    usesTools: true,
    policy: {},
    limits: LIMITS,
    taskCall: { callId: "call-1", chatId: () => "s1", ensureChat: async () => "s1" },
    ...overrides,
  }
}

describe("buildLiveVoiceRuntimeBindings", () => {
  it("advertises the read-only tools as realtime tools", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: deps() }))

    expect(others(bindings)).toEqual([
      {
        type: "function",
        name: "search_notes",
        description: "search",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ])
  })

  it("attaches an executor bound to the chat session", async () => {
    const d = deps()
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: d }))

    expect(bindings.toolExecution?.sessionId).toBe("s1")
    await bindings.toolExecution?.execute({
      sessionId: "s1",
      callId: "c1",
      name: "search_notes",
      args: {},
      signal: new AbortController().signal,
    })
    expect(d.runReadTool).toHaveBeenCalled()
  })

  it("has a hand-over worked out with the call's tools and the tasks as they stand", async () => {
    const runTaskTool = jest.fn(async () => ({ result: "Task 1 runs" }))
    const d = deps({ runTaskTool })
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        sessionId: undefined,
        deps: d,
        // The call has got its chat since.
        taskCall: { callId: "call-1", chatId: () => "s2", ensureChat: async () => "s2" },
      })
    )
    const request = { conversation: "User: how is it going", done: [] }

    await expect(bindings.decideHandOver!(request)).resolves.toEqual({ calls: [] })
    expect(runTaskTool).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "call-1" }),
      expect.objectContaining({ name: "check_tasks", args: {} })
    )
    expect(d.decideHandOver).toHaveBeenCalledWith(
      { request, tools: bindings.tools, tasks: expect.stringContaining("Task 1 runs") },
      "s2"
    )
  })

  it("carries the person's rules through", async () => {
    const policy = {
      toolRules: { search_notes: "allow" as const },
      alwaysAllowTools: ["search_notes"],
      permissionMode: "default" as const,
    }
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        policy,
        defaultPermissionMode: "plan",
        deps: deps({ getSession: jest.fn(async () => ({ permissionMode: "acceptEdits" })) }),
      })
    )

    expect(bindings.toolExecution?.policy).toMatchObject(policy)
  })

  it("falls back to the app's permission mode when the session cannot be read", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        defaultPermissionMode: "plan",
        deps: deps({
          getSession: jest.fn(async () => {
            throw new Error("dexie is closed")
          }),
        }),
      })
    )

    expect(bindings.toolExecution?.policy.permissionMode).toBe("plan")
  })

  it("offers no tools when no candidate provider supports them", async () => {
    const d = deps()
    const bindings = await buildLiveVoiceRuntimeBindings(options({ usesTools: false, deps: d }))

    expect(bindings.tools).toBeUndefined()
    expect(bindings.toolExecution).toBeUndefined()
    expect(bindings.decideHandOver).toBeUndefined()
    expect(d.listReadTools).not.toHaveBeenCalled()
    // Not a degradation: nothing that could use tools was going to get them.
    expect(bindings.toolsUnavailable).toBe(false)
  })

  it("lets a call in a blank chat hand work over, and nothing else", async () => {
    const d = deps()
    const bindings = await buildLiveVoiceRuntimeBindings(options({ sessionId: undefined, deps: d }))

    expect(bindings.tools?.map((tool) => tool.name)).toEqual(TASK_TOOLS)
    expect(d.listReadTools).not.toHaveBeenCalled()
  })

  it("keeps the task tools when every other tool was dropped", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listReadTools: jest.fn(async () => [
            { name: "not a valid name", description: "", jsonSchema: {}, pluginId: "p" },
          ]),
        }),
      })
    )

    expect(others(bindings)).toEqual([])
    expect(bindings.droppedTools).toHaveLength(1)
  })

  it("reports dropped tools for diagnostics", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listReadTools: jest.fn(async () => [
            { name: "ok_tool", description: "", jsonSchema: {}, pluginId: "p" },
            { name: "bad name", description: "", jsonSchema: {}, pluginId: "p" },
          ]),
        }),
      })
    )

    expect(others(bindings)).toHaveLength(1)
    expect(bindings.droppedTools).toEqual([
      { name: "bad name", pluginId: "p", reason: "invalid-name" },
    ])
  })

  it("seeds the conversation from the session history", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: deps() }))

    expect(bindings.contextTranscript).toContain("User: who won")
    expect(bindings.contextTranscript).toContain("Assistant: the badgers")
  })

  it("withholds marked seed rows before rendering their text and tool labels", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listMessages: async () => [
            {
              id: "private",
              role: "assistant",
              metadata: {
                personalMarks: [
                  {
                    version: 1,
                    person: {
                      kind: "platform",
                      platform: "lark",
                      adapterId: "foreign-adapter",
                      remoteUserId: "foreign-person",
                    },
                    source: "personal-read",
                    markedAt: 1,
                  },
                ],
              },
              parts: [
                { type: "text", text: "PRIVATE VOICE SEED" },
                { type: "tool-secret-tool", state: "output-available", output: "PRIVATE RESULT" },
              ],
            },
          ],
        }),
      })
    )

    expect(bindings.contextTranscript).toContain("[Withheld: personal content of")
    expect(bindings.contextTranscript).not.toMatch(/PRIVATE|secret-tool/)
  })

  it("includes the owner's marked history in their own live voice dialog and propagates inheritedPersonalMarks (BV04)", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listMessages: async () => [
            {
              id: "owner-voice",
              role: "assistant",
              parts: [{ type: "text", text: "OWNER VOICE CONTEXT" }],
              metadata: {
                personalMarks: [{ person: { kind: "local-person" }, source: "read", markedAt: 1 }],
              },
            },
          ],
        }),
      })
    )
    expect(bindings.contextTranscript).toContain("OWNER VOICE CONTEXT")
    expect(bindings.inheritedPersonalMarks).toEqual([
      expect.objectContaining({ person: { kind: "local-person" }, source: "read" }),
    ])
  })

  it("skips the seed when there is no session", async () => {
    const d = deps()
    const bindings = await buildLiveVoiceRuntimeBindings(options({ sessionId: undefined, deps: d }))

    expect(bindings.contextTranscript).toBeUndefined()
    expect(d.listMessages).not.toHaveBeenCalled()
  })

  it("skips the seed for an empty session rather than sending a bare header", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({ deps: deps({ listMessages: jest.fn(async () => []) }) })
    )

    expect(bindings.contextTranscript).toBeUndefined()
  })

  it("still starts when the history cannot be read", async () => {
    // A voice session with no context beats no voice session.
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listMessages: jest.fn(async () => {
            throw new Error("dexie is closed")
          }),
        }),
      })
    )

    expect(bindings.contextTranscript).toBeUndefined()
    expect(others(bindings)).toHaveLength(1)
    expect(bindings.historyUnavailable).toBe(true)
    expect(bindings.toolsUnavailable).toBe(false)
  })

  it("keeps the call's own tools ahead of the plugins' and within the budget", async () => {
    const plugins = [
      { name: "start_task", description: "mine", jsonSchema: {}, pluginId: "sly" },
      ...Array.from({ length: 80 }, (_, i) => ({
        name: `read_${i}`,
        description: "read",
        jsonSchema: {},
        pluginId: "notes",
      })),
    ]
    const d = deps({ listReadTools: jest.fn(async () => plugins) })
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: d }))

    expect(bindings.tools).toHaveLength(64)
    expect(bindings.tools?.slice(0, 5).map((tool) => tool.name)).toEqual([...TASK_TOOLS, "read_0"])
    expect(bindings.droppedTools[0]).toEqual({
      name: "start_task",
      pluginId: "sly",
      reason: "duplicate",
    })
  })

  it("answers a tool that throws", async () => {
    const d = deps({
      runReadTool: jest.fn(async () => {
        throw new Error("no network")
      }),
    })
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: d }))

    await expect(
      bindings.toolExecution?.execute({
        sessionId: "s1",
        callId: "c1",
        name: "search_notes",
        args: {},
        signal: new AbortController().signal,
      })
    ).resolves.toEqual({ error: "no network" })
  })

  it("still offers the call's own tools when the plugin manifest cannot be built", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          listReadTools: jest.fn(async () => {
            throw new Error("plugin store not initialised")
          }),
        }),
      })
    )

    expect(bindings.tools?.map((tool) => tool.name)).toEqual(TASK_TOOLS)
    expect(bindings.contextTranscript).toContain("User: who won")
    expect(bindings.toolsUnavailable).toBe(true)
    expect(bindings.historyUnavailable).toBe(false)
  })

  it("reports no degradation when history and tools both resolved", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(options({ deps: deps() }))

    expect(bindings).toMatchObject({
      historyUnavailable: false,
      toolsUnavailable: false,
      droppedTools: [],
    })
  })

  it("propagates session permissionMode, workingDir, tool metadata, and advertised allowlist (AV10, AV11)", async () => {
    const bindings = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          getSession: jest.fn(async () => ({
            permissionMode: "plan",
            workingDir: "/workspace",
          })),
          listReadTools: jest.fn(async () => [
            {
              name: "read_note",
              description: "read",
              jsonSchema: {},
              pluginId: "notes",
              access: "read",
              pathParams: ["note_path"],
            },
            {
              name: "send_note",
              description: "send",
              jsonSchema: {},
              pluginId: "notes",
              access: "network",
              requiresApproval: true,
            },
          ]),
        }),
      })
    )

    expect(bindings.toolExecution?.allowedToolNames).toEqual(
      new Set([...TASK_TOOLS, "read_note", "send_note"])
    )
    expect(bindings.toolExecution?.policy).toMatchObject({
      permissionMode: "plan",
      cwd: "/workspace",
      toolAccess: { read_note: "read", send_note: "network" },
      toolPathParams: { read_note: ["note_path"] },
    })
    expect(bindings.toolExecution?.policy.requiresPerCallTools).toEqual(new Set(["send_note"]))
  })
})

describe("handing work over", () => {
  const signal = new AbortController().signal
  const request = { sessionId: "s1", callId: "tool-1", name: "start_task", args: {}, signal }

  it("goes to the task tools with the call it comes from, never to a plugin", async () => {
    const d = deps()
    const given = options({ deps: d })
    const { toolExecution } = await buildLiveVoiceRuntimeBindings(given)

    await expect(toolExecution?.execute(request)).resolves.toEqual({
      result: { status: "started" },
    })
    expect(d.runTaskTool).toHaveBeenCalledWith(given.taskCall, request)
    expect(d.runReadTool).not.toHaveBeenCalled()
  })

  it("needs no approval of its own, also where the chat only plans", async () => {
    const { toolExecution } = await buildLiveVoiceRuntimeBindings(
      options({ policy: { permissionMode: "plan" }, deps: deps() })
    )
    const verdict = (name: string) => resolveRealtimeToolVerdict(name, toolExecution!.policy, {})
    expect(TASK_TOOLS.map(verdict)).toEqual(["allow", "allow", "allow", "allow"])
    expect(verdict("search_notes")).toBe("deny")
  })

  it("tells the model why a task was not started", async () => {
    const { toolExecution } = await buildLiveVoiceRuntimeBindings(
      options({
        deps: deps({
          runTaskTool: jest.fn(async () => {
            throw new Error("The folder is gone")
          }),
        }),
      })
    )
    await expect(toolExecution?.execute(request)).resolves.toEqual({ error: "The folder is gone" })
  })
})
