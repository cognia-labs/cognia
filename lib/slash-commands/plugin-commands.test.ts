import { manifestSlashCommands } from "./manifest"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => undefined) }))
import { getSession } from "@/lib/db/sessions"
import {
  pluginSlashCommandsToSlashCommands,
  getPluginSlashCommands,
  slashCommandToken,
} from "./plugin-commands"
import {
  registerSlashCommand,
  unregisterSlashCommand,
  slashCommandCredentialContext,
  type SlashCommandContext,
  bindLazySlashCommands,
  seedBuiltinSlashCommands,
  __resetSlashCommandsForTesting,
} from "./registry"
import type { SlashContext } from "./builtin"

afterEach(() => {
  __resetSlashCommandsForTesting()
  jest.restoreAllMocks()
})

function makeCtx(over: Partial<SlashContext> = {}): SlashContext {
  return {
    args: "",
    activeSessionId: null,
    chatStatus: "idle",
    currentPermissionMode: null,
    startNewSession: jest.fn(),
    openSettings: jest.fn(),
    setPermissionMode: jest.fn(),
    pushSystemMessage: jest.fn(),
    ...over,
  } as SlashContext
}

describe("pluginSlashCommandsToSlashCommands", () => {
  it("uses the same token for pre-install metadata and runtime projection", () => {
    const metadata = { id: "plugin.run", name: " //friendly " }
    const [command] = pluginSlashCommandsToSlashCommands([
      { ...metadata, source: "plugin", handler: () => ({}) },
    ])
    expect(slashCommandToken(metadata)).toBe("friendly")
    expect(command.name).toBe(slashCommandToken(metadata))
    expect(slashCommandToken({ id: "plugin.run", name: "Display title" })).toBe("plugin.run")
  })
  it("maps a plugin definition to the composer SlashCommand shape", () => {
    const [cmd] = pluginSlashCommandsToSlashCommands([
      {
        id: "git-tools.status",
        name: "Git status",
        description: "Show repo status",
        shortcut: "<path>",
        source: "plugin",
        pluginId: "git-tools",
        category: "vcs",
        handler: () => ({}),
      },
    ])
    expect(cmd).toMatchObject({
      name: "git-tools.status",
      description: "Show repo status",
      scope: "plugin",
      category: "vcs",
      argumentHint: "<path>",
    })
    expect(typeof cmd.handler).toBe("function")
  })

  it("describes through the caller's resolver, falling back to the declared text", () => {
    const mapped = pluginSlashCommandsToSlashCommands(
      [
        {
          id: "p.a",
          name: "A",
          description: "Declared",
          descriptionKey: "commands.a.description",
          source: "plugin",
          pluginId: "p",
          handler: () => ({}),
        },
        {
          id: "p.b",
          name: "B",
          description: "Only declared",
          source: "plugin",
          handler: () => ({}),
        },
      ],
      (def) => (def.descriptionKey ? "已本地化" : undefined)
    )
    expect(mapped.map((cmd) => cmd.description)).toEqual(["已本地化", "Only declared"])
  })

  it("defaults category to 'plugins' and tolerates a missing description", () => {
    const [cmd] = pluginSlashCommandsToSlashCommands([
      { id: "x.y", name: "Y", source: "plugin", handler: () => ({}) },
    ])
    expect(cmd.category).toBe("plugins")
    expect(cmd.description).toBe("")
  })

  it("excludes builtin-source definitions (they self-seed → would duplicate)", () => {
    seedBuiltinSlashCommands([{ name: "help", description: "List commands." }])
    registerSlashCommand({ id: "p.one", name: "One", source: "plugin", handler: () => ({}) })
    const mapped = getPluginSlashCommands()
    expect(mapped).toHaveLength(1)
  })
})

describe("typed token", () => {
  it("shares one manifest dictionary with the description resolver for every alias", () => {
    const i18n = { locales: { en: { "commands.run": "Run" } } }
    const defs = manifestSlashCommands("p", {
      id: "run",
      name: "/run",
      aliases: ["launch"],
      descriptionKey: "commands.run",
    })
    bindLazySlashCommands(() => defs.map((def) => ({ ...def, activationId: "run", i18n })))
    const descriptions = getPluginSlashCommands((def) => {
      expect(def.i18n).toBe(i18n)
      return def.i18n?.locales.en?.[def.descriptionKey!]
    })
    expect(descriptions.map((command) => command.description)).toEqual(["Run", "Run"])
  })

  it("shows cold aliases and the incumbent token without inserting inactive handlers into the live registry", () => {
    const route = manifestSlashCommands("future", {
      id: "run",
      name: "/go",
      aliases: ["Jump", "jump"],
    })
    const binding = bindLazySlashCommands(() =>
      route.map((entry) => ({ ...entry, activationId: "run" }))
    )
    expect(getPluginSlashCommands().map((cmd) => cmd.name)).toEqual(["go", "jump"])
    registerSlashCommand({
      id: "current.run",
      name: "go",
      source: "plugin",
      pluginId: "current",
      handler: () => ({}),
    })
    expect(getPluginSlashCommands().map((cmd) => cmd.name)).toEqual(["go", "future.run", "jump"])
    binding.dispose()
    expect(getPluginSlashCommands().map((cmd) => cmd.name)).toEqual(["go"])
  })

  // The projected `name` IS what the user types. It used to be `def.id`
  // verbatim, which made every declared `name` inert — a plugin registering
  // `{ id: "screenshot.capture", name: "/screenshot" }` was only reachable as
  // `/screenshot.capture`, and a manifest-declared command (namespaced by the
  // manager to `<pluginId>.<commandId>`) would only have been reachable as
  // `/cognia-screenshot.screenshot`. `makePluginHandler` resolves by id, so
  // the token is free to be the friendly one.
  it("prefers the declared name and strips a leading slash", () => {
    registerSlashCommand({
      id: "cognia-screenshot.screenshot",
      name: "/screenshot",
      source: "plugin",
      handler: () => ({}),
    })
    expect(getPluginSlashCommands().map((c) => c.name)).toEqual(["screenshot"])
  })

  it("falls back to the id when the name is absent or not a single token", () => {
    registerSlashCommand({ id: "p.noname", name: "", source: "plugin", handler: () => ({}) })
    registerSlashCommand({
      id: "p.spaced",
      name: "Two Words",
      source: "plugin",
      handler: () => ({}),
    })
    expect(
      getPluginSlashCommands()
        .map((c) => c.name)
        .sort()
    ).toEqual(["p.noname", "p.spaced"])
  })

  it("keeps a colliding command reachable under its id (first wins)", () => {
    // The composer keys its submit-time map by name, so a silent collision
    // would make one command unreachable.
    registerSlashCommand({ id: "a.dup", name: "/dup", source: "plugin", handler: () => ({}) })
    registerSlashCommand({ id: "b.dup", name: "/dup", source: "plugin", handler: () => ({}) })
    const names = getPluginSlashCommands().map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain("dup")
    expect(names).toContain("b.dup")
  })

  it("reserves canonical ids even when another plugin declares one as its friendly token", () => {
    const projected = pluginSlashCommandsToSlashCommands([
      { id: "b.run", name: "a.run", pluginId: "b", source: "plugin", handler: () => ({}) },
      { id: "a.run", name: "go", pluginId: "a", source: "plugin", handler: () => ({}) },
    ])
    expect(projected.map((entry) => entry.name)).toEqual(["b.run", "go"])
  })

  it("rejects the same plugin after an A to B to A rebind during session lookup", async () => {
    setActiveRuntimeTargetContext("acct_command", "host-a")
    try {
      const old = jest.fn(() => ({}))
      const replacement = jest.fn(() => ({ message: "replacement" }))
      const def = { id: "p.run", name: "go", pluginId: "p", source: "plugin" as const }
      registerSlashCommand({ ...def, handler: old })
      const [selected] = getPluginSlashCommands()
      jest.mocked(getSession).mockImplementationOnce(async () => {
        setActiveRuntimeTargetContext("acct_command", "host-b")
        setActiveRuntimeTargetContext("acct_command", "host-a")
        registerSlashCommand({ ...def, handler: replacement })
        return undefined
      })
      const ctx = makeCtx({ activeSessionId: "session" })
      await selected.handler!(ctx)
      expect(replacement).not.toHaveBeenCalled()
      expect(old).not.toHaveBeenCalled()
      expect(ctx.pushSystemMessage).not.toHaveBeenCalled()
    } finally {
      clearActiveRuntimeTargetContext()
    }
  })

  it("keeps a prior selection tied to its owner after session lookup", async () => {
    const stale = jest.fn(() => ({}))
    const current = jest.fn(() => ({}))
    registerSlashCommand({ id: "run", name: "go", pluginId: "a", source: "plugin", handler: stale })
    const [selected] = getPluginSlashCommands()
    jest.mocked(getSession).mockImplementationOnce(async () => {
      unregisterSlashCommand("run")
      registerSlashCommand({
        id: "run",
        name: "go",
        pluginId: "b",
        source: "plugin",
        handler: current,
      })
      return undefined
    })
    await selected.handler!(makeCtx({ activeSessionId: "session" }))
    expect(current).not.toHaveBeenCalled()
    expect(stale).not.toHaveBeenCalled()
  })

  it("still dispatches by id, not by the projected token", async () => {
    const handler = jest.fn(() => ({ message: "ran" }))
    registerSlashCommand({ id: "p.byid", name: "/friendly", source: "plugin", handler })
    const cmd = getPluginSlashCommands().find((c) => c.name === "friendly")!
    const pushSystemMessage = jest.fn()
    await cmd.handler?.({ args: "", pushSystemMessage } as never)
    expect(handler).toHaveBeenCalled()
    expect(pushSystemMessage).toHaveBeenCalledWith("ran")
  })
})

describe("plugin command adapter handler", () => {
  it("keeps the OCR text visible when the host cannot insert into a draft", async () => {
    registerSlashCommand({
      id: "cognia-ocr.ocr",
      name: "ocr",
      source: "plugin",
      handler: () => ({ message: "recognized text", payload: { composerText: "recognized text" } }),
    })
    const ctx = makeCtx({ insertIntoDraft: jest.fn(() => false) })
    await getPluginSlashCommands()[0].handler!(ctx)
    expect(ctx.pushSystemMessage).toHaveBeenCalledWith("recognized text")
  })

  it("dispatches through the registry and pushes the returned message", async () => {
    const handler = jest.fn(async (args: string) => ({ message: `ran with: ${args}` }))
    registerSlashCommand({ id: "echo.it", name: "Echo", source: "plugin", handler })
    const [cmd] = getPluginSlashCommands()
    const ctx = makeCtx({ args: "hello", activeSessionId: "s1" })
    await cmd.handler!(ctx)
    expect(handler).toHaveBeenCalledWith("hello", {
      sessionId: "s1",
      signal: expect.any(AbortSignal),
    })
    expect(ctx.pushSystemMessage).toHaveBeenCalledWith("ran with: hello")
  })

  it("uses the original direct invocation context and releases it once the command returns", async () => {
    let received: SlashCommandContext | undefined
    registerSlashCommand({
      id: "research.run",
      name: "research",
      pluginId: "research",
      source: "plugin",
      handler: async (_args, context) => {
        received = context
        await Promise.resolve()
        expect(slashCommandCredentialContext(context, "research.run")).toEqual({
          sessionId: "s1",
          localAuthorization: LOCAL_PERSON_RUN,
        })
        expect(slashCommandCredentialContext(context, "research.other")).toBeUndefined()
        return {}
      },
    })
    await getPluginSlashCommands()[0].handler!(makeCtx({ activeSessionId: "s1" }))
    expect(received?.signal?.aborted).toBe(false)
    expect(slashCommandCredentialContext(received, "research.run")).toBeUndefined()
    setActiveRuntimeTargetContext("acct_command", "next-host")
    try {
      expect(received?.signal?.aborted).toBe(false)
    } finally {
      clearActiveRuntimeTargetContext()
    }
  })

  it("forwards live cancellation and progress through the composer adapter", async () => {
    const controller = new AbortController()
    const reportProgress = jest.fn()
    registerSlashCommand({
      id: "research.run",
      name: "research",
      source: "plugin",
      handler: (_args, context) => {
        context?.reportProgress?.(0.25, "Searching")
        controller.abort()
        expect(context?.signal?.aborted).toBe(true)
        return {}
      },
    })
    await getPluginSlashCommands()[0].handler!(
      makeCtx({ signal: controller.signal, reportProgress })
    )
    expect(reportProgress).toHaveBeenCalledWith(0.25, "Searching")
  })

  it("does not push a system message when the handler returns no message", async () => {
    registerSlashCommand({
      id: "silent.cmd",
      name: "Silent",
      source: "plugin",
      handler: () => ({}),
    })
    const [cmd] = getPluginSlashCommands()
    const ctx = makeCtx()
    await cmd.handler!(ctx)
    expect(ctx.pushSystemMessage).not.toHaveBeenCalled()
  })
})

it("resolves the character for the invoking session", async () => {
  jest.mocked(getSession).mockResolvedValueOnce({ characterId: "c1" } as never)
  const handler = jest.fn(() => ({}))
  registerSlashCommand({ id: "p.run", name: "run", source: "plugin", handler })
  await getPluginSlashCommands()[0].handler!(makeCtx({ activeSessionId: "s1" }))
  expect(handler).toHaveBeenCalledWith("", {
    sessionId: "s1",
    characterId: "c1",
    signal: expect.any(AbortSignal),
  })
})

it("still dispatches when session lookup fails", async () => {
  jest.mocked(getSession).mockRejectedValueOnce(new Error("unavailable"))
  const handler = jest.fn(() => ({}))
  registerSlashCommand({ id: "p.run", name: "run", source: "plugin", handler })
  await getPluginSlashCommands()[0].handler!(makeCtx({ activeSessionId: "s1" }))
  expect(handler).toHaveBeenCalledWith("", { sessionId: "s1", signal: expect.any(AbortSignal) })
})

it("does not dispatch a screenshot cancelled while resolving the invoking session", async () => {
  const controller = new AbortController()
  jest.mocked(getSession).mockImplementationOnce(async () => {
    controller.abort()
    return undefined
  })
  const handler = jest.fn(() => ({ message: "captured" }))
  registerSlashCommand({
    id: "cognia-screenshot.screenshot",
    name: "screenshot",
    source: "plugin",
    handler,
  })
  const ctx = makeCtx({ activeSessionId: "chat", signal: controller.signal })
  await getPluginSlashCommands()[0].handler!(ctx)
  expect(handler).not.toHaveBeenCalled()
  expect(ctx.pushSystemMessage).not.toHaveBeenCalled()
})
