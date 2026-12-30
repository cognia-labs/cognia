import type { ToolCallContext, ToolSurfaceContext } from "@/lib/modules/manifest-types"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { hostCommandExecution } from "@/lib/plugin/core/invocation-identity"

import {
  __resetSlashCommandsForTesting,
  bindLazySlashCommands,
  registerSlashCommand,
  seedBuiltinSlashCommands,
} from "./registry"
import { manifestSlashCommands } from "./manifest"
const mockListSlashCommands = jest.fn()
jest.mock("./registry", () => {
  const registry = jest.requireActual("./registry")
  return {
    ...registry,
    listSlashCommands: () => {
      mockListSlashCommands()
      return registry.listSlashCommands()
    },
  }
})

import {
  SLASH_COMMAND_TOOL_NAME,
  __setSlashToolDepsForTesting,
  buildSlashCommandToolEntries,
  runSlashCommandTool,
  toolFamily,
  type SlashToolRunDeps,
} from "./agent-tools"

describe("SlashCommand tool", () => {
  it("builds a SlashCommand manifest entry, embedding available commands", () => {
    const entries = buildSlashCommandToolEntries([
      { name: "status", description: "Show status" },
      { name: "deploy" },
    ])
    expect(entries).toHaveLength(1)
    const [e] = entries
    expect(e.name).toBe(SLASH_COMMAND_TOOL_NAME)
    expect(e.description).toMatch(/\/status: Show status/)
    expect(e.description).toMatch(/\/deploy/)
    // Honest limitation is stated.
    expect(e.description).toMatch(/chat composer/)
  })

  it("works with no command list", () => {
    const [e] = buildSlashCommandToolEntries()
    expect(e.description).not.toMatch(/Available commands/)
  })

  it("dispatches a command and returns its message, adding the leading slash", async () => {
    const calls: string[] = []
    const deps: SlashToolRunDeps = {
      dispatch: async (line) => {
        calls.push(line)
        return { message: "done" }
      },
    }
    const out = await runSlashCommandTool(
      SLASH_COMMAND_TOOL_NAME,
      { command: "status now" },
      deps,
      { sessionId: "s1" }
    )
    expect(out).toBe("done")
    expect(calls).toEqual(["/status now"])
  })

  it("serialises message + payload, and reports unknown commands", async () => {
    const both: SlashToolRunDeps = {
      dispatch: async () => ({ message: "ok", payload: { n: 1 } }),
    }
    const out = (await runSlashCommandTool(
      SLASH_COMMAND_TOOL_NAME,
      { command: "/x" },
      both
    )) as string
    expect(out).toContain("ok")
    expect(out).toContain('"n": 1')

    const unknown: SlashToolRunDeps = { dispatch: async () => null }
    expect(
      await runSlashCommandTool(SLASH_COMMAND_TOOL_NAME, { command: "/ghost" }, unknown)
    ).toMatch(/unknown slash command: \/ghost/)
  })

  it("returns errors for missing command, no dispatcher, and wrong tool", async () => {
    expect(await runSlashCommandTool(SLASH_COMMAND_TOOL_NAME, {}, {})).toMatch(
      /requires a `command`/
    )
    expect(await runSlashCommandTool(SLASH_COMMAND_TOOL_NAME, { command: "/x" }, {})).toMatch(
      /not available/
    )
    expect(await runSlashCommandTool("other", { command: "/x" }, {})).toMatch(/unknown slash tool/)
  })
})

describe("the slash-commands tool family", () => {
  function surfaceCtx(settings: ToolSurfaceContext["settings"]): ToolSurfaceContext {
    return {
      session: { id: "s1" } as ToolSurfaceContext["session"],
      agent: null,
      settings,
      activeGoal: null,
      prompts: { snapshot: null, context: {} },
      host: "cli",
      activeProject: null,
    }
  }

  afterEach(() => {
    __setSlashToolDepsForTesting(null)
    __resetSlashCommandsForTesting()
    mockListSlashCommands.mockClear()
  })

  it("offers SlashCommand with the registered commands once opted in, on any host", async () => {
    seedBuiltinSlashCommands([{ name: "status", description: "Show status" }])
    const surface = await toolFamily.surface(
      surfaceCtx({ selfInvokeTools: { slashCommand: true } } as ToolSurfaceContext["settings"])
    )
    expect(surface?.tools.map((tool) => tool.name)).toEqual([SLASH_COMMAND_TOOL_NAME])
    expect(surface?.tools[0].description).toMatch(/\/status: Show status/)
  })

  it("advertises routable plugin tokens before builtin stubs, including lazy and colliding commands", async () => {
    seedBuiltinSlashCommands(
      Array.from({ length: 65 }, (_, i) => ({ name: `native-${i}`, description: "native" }))
    )
    const [skill] = manifestSlashCommands("cognia-anthropic-skills", {
      id: "skill",
      name: "/skill",
    })
    bindLazySlashCommands(() => [{ ...skill, activationId: "skill" }])
    for (const id of ["research", "other"]) {
      const [entry] = manifestSlashCommands(id, { id: "research", name: "/research" })
      registerSlashCommand({ ...entry, handler: () => ({ message: id }) })
    }
    const surface = await toolFamily.surface(
      surfaceCtx({ selfInvokeTools: { slashCommand: true } } as ToolSurfaceContext["settings"])
    )
    const tokens = [...(surface?.tools[0].description ?? "").matchAll(/^- (\S+)/gm)].map(
      ([, token]) => token.replace(/:$/, "")
    )
    expect(tokens).toHaveLength(60)
    expect(tokens).toEqual(expect.arrayContaining(["/skill", "/research", "/other.research"]))
    expect(tokens.every((token) => !token.startsWith("//"))).toBe(true)
    const call: ToolCallContext = {
      sessionId: "sess-Z",
      executionRunId: "run",
      toolUseId: "use-1",
      outboundAuthorization: { kind: "tool-call", sessionId: "sess-Z", toolUseId: "use-1" },
    }
    for (const token of tokens.filter((token) => token.includes("research"))) {
      await expect(toolFamily.run(SLASH_COMMAND_TOOL_NAME, { command: token }, call)).resolves.toBe(
        token === "/research" ? "research" : "other"
      )
    }
  })

  it("normalizes a manifest name and a previously advertised extra slash", async () => {
    const [entry] = manifestSlashCommands("cognia-deep-research", {
      id: "research",
      name: "/research",
    })
    registerSlashCommand({ ...entry, handler: () => ({ message: "research-ok" }) })
    const surface = await toolFamily.surface(
      surfaceCtx({ selfInvokeTools: { slashCommand: true } } as ToolSurfaceContext["settings"])
    )
    expect(surface?.tools[0].description).toContain("- /research:")
    expect(surface?.tools[0].description).not.toContain("//research")
    await expect(
      toolFamily.run(
        SLASH_COMMAND_TOOL_NAME,
        { command: "//research" },
        {
          sessionId: "sess-Z",
          executionRunId: "run",
          toolUseId: "use-1",
          outboundAuthorization: { kind: "tool-call", sessionId: "sess-Z", toolUseId: "use-1" },
        }
      )
    ).resolves.toBe("research-ok")
  })

  it("offers nothing until opted in", async () => {
    expect(await toolFamily.surface(surfaceCtx(null))).toBeNull()
    expect(mockListSlashCommands).not.toHaveBeenCalled()
  })

  it("does not dispatch when the Host changes while the registry loads", async () => {
    const dispatch = jest.fn(async () => ({ message: "wrong host" }))
    __setSlashToolDepsForTesting(async () => {
      await runRuntimeTargetTransition(async () => {})
      return { dispatch }
    })
    const result = await toolFamily.run(
      SLASH_COMMAND_TOOL_NAME,
      { command: "/research topic" },
      {
        sessionId: "sess-Z",
        executionRunId: "exact-run",
        toolUseId: "use-1",
        outboundAuthorization: { kind: "tool-call", sessionId: "sess-Z", toolUseId: "use-1" },
      }
    )
    expect(dispatch).not.toHaveBeenCalled()
    expect(result).toMatch(/cancelled/)
  })

  it("passes cancellation to the same context carrying the host command attempt", async () => {
    const controller = new AbortController()
    __setSlashToolDepsForTesting(() => ({
      dispatch: async (_line, context) => {
        expect(hostCommandExecution(context)?.executionRunId).toBe("exact-run")
        expect(context.signal?.aborted).toBe(false)
        controller.abort()
        expect(context.signal?.aborted).toBe(true)
        return { message: "confirmed" }
      },
    }))
    const result = await toolFamily.run(
      SLASH_COMMAND_TOOL_NAME,
      { command: "/research topic" },
      {
        sessionId: "sess-Z",
        toolUseId: "use-1",
        signal: controller.signal,
        executionRunId: "exact-run",
        outboundAuthorization: { kind: "tool-call", sessionId: "sess-Z", toolUseId: "use-1" },
      }
    )
    expect(result).toBe("confirmed")
  })

  it("runs the command as a host command of the calling conversation, under the call's run", async () => {
    const dispatch = jest.fn(async (_line: string, context: { sessionId?: string }) => {
      expect(hostCommandExecution(context)).toEqual({
        sessionId: "sess-Z",
        executionRunId: "exact-run",
      })
      return { message: "ran" }
    })
    __setSlashToolDepsForTesting(() => ({ dispatch }))
    const call: ToolCallContext = {
      sessionId: "sess-Z",
      toolUseId: "use-1",
      executionRunId: "exact-run",
      outboundAuthorization: { kind: "tool-call", sessionId: "sess-Z", toolUseId: "use-1" },
    }
    expect(
      await toolFamily.run(
        SLASH_COMMAND_TOOL_NAME,
        { command: "/status", executionRunId: "forged" },
        call
      )
    ).toBe("ran")
    expect(dispatch).toHaveBeenCalledWith("/status", {
      sessionId: "sess-Z",
      signal: expect.any(AbortSignal),
    })
  })
})
