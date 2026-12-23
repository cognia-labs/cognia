import { parseWorkflowArgs, rendererEnvironment, readOperatorInput } from "./workflow-chat-command"

it.each([false, true])(
  "drains a resumed Squad before disposing it (failed write: %s)",
  async (fail) => {
    const dispose = jest.fn()
    let finish!: () => void
    const write = new Promise<void>((resolve, reject) => {
      finish = () => (fail ? reject(new Error("write failed")) : resolve())
    })
    const flush = jest.fn(() => write)
    jest.doMock("@/lib/db/sessions", () => ({
      getSession: async () => ({ id: "s", squadId: "team", providerOverride: "p", model: "m" }),
    }))
    jest.doMock("@/lib/chat/start-session", () => ({}))
    jest.doMock("@/lib/squads/bootstrap", () => ({
      runSquadBootstrap: () => ({ done: Promise.resolve({ ok: true }), dispose }),
    }))
    jest.doMock("@/stores/squads/agent-team-store/store", () => ({
      useAgentTeamStore: { getState: () => ({ teams: { team: {} } }) },
    }))
    jest.doMock("@/stores/squads/agent-team-store/dexie-bridge", () => ({
      flushAgentTeamDexieBridge: flush,
    }))
    try {
      const cleanup: (() => void | Promise<unknown>)[] = []
      await jest.isolateModulesAsync(async () => {
        const { openTarget } = await import("./workflow-chat-command")
        await openTarget({ plugin: "example", resume: "s" }, "p", "m", cleanup)
        const closing = cleanup[0]()
        await Promise.resolve()
        expect(dispose).not.toHaveBeenCalled()
        expect(flush).toHaveBeenCalledTimes(1)
        finish()
        if (fail) await expect(closing).rejects.toThrow("write failed")
        else await closing
        expect(dispose).toHaveBeenCalledTimes(1)
      })
    } finally {
      for (const key of [
        "@/lib/db/sessions",
        "@/lib/chat/start-session",
        "@/lib/squads/bootstrap",
        "@/stores/squads/agent-team-store/store",
        "@/stores/squads/agent-team-store/dexie-bridge",
      ])
        jest.dontMock(key)
    }
  }
)

it("requires a named trusted plugin and refuses ambiguous or foreign pairings", () => {
  expect(parseWorkflowArgs(["--trust-frontend", "example", "--resume", "s_1"])).toEqual({
    plugin: "example",
    resume: "s_1",
  })
  for (const args of [
    [],
    ["--trust-frontend", "../other"],
    ["--trust-frontend", "x", "--resume", "a", "--squad", "b"],
    ["--trust-frontend", "x", "--peer", "1"],
    ["--trust-frontend", "x", "--resume", "one", "--resume", "two"],
  ])
    expect(() => parseWorkflowArgs(args)).toThrow()
})
it("does not inherit credentials, signing urls or script overrides into the renderer", () => {
  const env = rendererEnvironment({ sessionId: "one", squadId: "team" })
  expect(env).toEqual({ COGNIA_WORKFLOW_SESSION: "one", COGNIA_WORKFLOW_SQUAD: "team" })
})
it("binds operator actions to explicit previews and refuses injected transport fields", () => {
  expect(readOperatorInput('{"kind":"turn","text":"Read it"}')).toEqual({
    kind: "turn",
    text: "Read it",
  })
  for (const data of [
    { kind: "decision", approved: true },
    { kind: "permit", id: "x", approved: "true" },
    { kind: "review", action: "write" },
    { kind: "select", id: "a", root: "/x" },
    { kind: "turn", text: "x", sessionId: "other" },
    { kind: "control", action: "approve", runId: "a" },
  ])
    expect(() => readOperatorInput(JSON.stringify(data))).toThrow()
})

it("restores Host mode when the requested plugin cannot be admitted", async () => {
  const g = globalThis as Record<string, unknown>
  const old = g.__COGNIA_HEADLESS__
  jest.doMock("../config/load", () => ({ resolveHome: () => process.cwd() }))
  jest.doMock("../config/to-build-context", () => ({}))
  jest.doMock("@/lib/headless/node-indexeddb", () => ({}))
  jest.doMock("../plugin/host", () => ({ defaultDiscoverDiskPlugins: async () => [] }))
  try {
    const { workflowChatCommand } = await import("./workflow-chat-command")
    await expect(
      workflowChatCommand(["--trust-frontend", "missing"], {
        write: jest.fn(),
        json: jest.fn(),
        error: jest.fn(),
      })
    ).rejects.toThrow("Install the selected frontend plugin")
    expect(g.__COGNIA_HEADLESS__).toBe(old)
  } finally {
    if (old === undefined) delete g.__COGNIA_HEADLESS__
    else g.__COGNIA_HEADLESS__ = old
    for (const key of [
      "../config/load",
      "../config/to-build-context",
      "@/lib/headless/node-indexeddb",
      "../plugin/host",
    ])
      jest.dontMock(key)
  }
})

it("only trusts the exact single-file desktop package in the native install directory", async () => {
  const { mkdtemp, writeFile, rm, symlink } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { createHash } = await import("node:crypto")
  const { installedDesktopPlugin } = await import("./workflow-chat-command")
  const root = await (
    await import("node:fs/promises")
  ).realpath(await mkdtemp(join(tmpdir(), "workflow-plugin-")))
  const manifest = JSON.stringify({
    id: "p",
    name: "P",
    type: "frontend",
    version: "1.0.0",
    main: "index.mjs",
    runtimeCompatibility: { headless: { availability: "supported", entrypoint: "index.mjs" } },
  })
  const file = join(root, "index.mjs")
  const digest = createHash("sha256").update(manifest).update("\0ok").digest("hex")
  try {
    await writeFile(join(root, "plugin.json"), manifest)
    await expect(installedDesktopPlugin(root, "p", digest)).rejects.toThrow()
    await writeFile(file, "ok")
    expect((await installedDesktopPlugin(root, "p", digest))[0].id).toBe("p")
    await expect(installedDesktopPlugin(root, "other", digest)).rejects.toThrow()
    await writeFile(file, "new")
    await expect(installedDesktopPlugin(root, "p", digest)).rejects.toThrow()
    if (process.platform !== "win32") {
      await rm(file)
      await writeFile(join(root, "other.mjs"), "ok")
      await symlink(join(root, "other.mjs"), file)
      await expect(installedDesktopPlugin(root, "p", digest)).rejects.toThrow()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
