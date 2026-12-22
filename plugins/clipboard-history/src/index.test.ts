/**
 * @jest-environment jsdom
 */

import type { PluginContext } from "@cognia/plugin-sdk"
import clipboardHistory, {
  MIN_POLL_INTERVAL_MS,
  normalizeConfig,
  toCodeSpan,
  type ClipboardEntry,
} from "./index"

type ToolExecute = (args: Record<string, unknown>, callCtx: { config: object }) => Promise<unknown>
type Hooks = {
  onCommand: (c: string, a: string[]) => Promise<boolean | { handled: boolean; message?: string }>
  onConfigChange: (config: Record<string, unknown>) => void
}

const EN: Record<string, string> = {
  "command.empty": "Clipboard history is empty.",
  "command.header": "Recent clipboard entries ({shown} of {total}, newest first):",
  "command.privacyNote": "Privacy mode is on: new captures are kept in memory only.",
}

function makeCtx(config: Record<string, unknown> = {}) {
  const tools: Record<string, ToolExecute> = {}
  const definitions: Record<string, { requiresApproval?: boolean; access?: string }> = {}
  const secureStore = new Map<string, unknown>()
  const disposers: Array<() => void | Promise<void>> = []
  const readText = jest.fn(async () => "")
  const setSecure = jest.fn(async (k: string, v: unknown) => {
    secureStore.set(k, v)
  })
  const getSecure = jest.fn(async (k: string) => secureStore.get(k))
  const registerToolResultRenderer = jest.fn((_tool: string, _render: unknown) => () => {})
  const warn = jest.fn()
  const ctx = {
    pluginId: "cognia-clipboard-history",
    config,
    logger: { info: jest.fn(), warn, error: jest.fn(), debug: jest.fn() },
    lifecycle: {
      signal: new AbortController().signal,
      onDispose: (dispose: () => void) => {
        disposers.push(dispose)
      },
    },
    clipboard: { readText },
    toolResult: { registerToolResultRenderer },
    i18n: {
      t: (key: string, params?: Record<string, string | number>) =>
        (EN[key] ?? key).replace(/\{(\w+)\}/g, (m, name: string) =>
          params?.[name] !== undefined ? String(params[name]) : m
        ),
      formatRelativeTime: () => "just now",
    },
    storage: { setSecure, getSecure },
    agent: {
      registerTool: (tool: {
        name: string
        definition: { requiresApproval?: boolean; access?: string }
        execute: ToolExecute
      }) => {
        tools[tool.name] = tool.execute
        definitions[tool.name] = tool.definition
      },
    },
  } as unknown as PluginContext
  const dispose = async () => {
    for (const d of disposers.reverse()) await d()
  }
  return {
    ctx,
    tools,
    definitions,
    secureStore,
    setSecure,
    getSecure,
    readText,
    registerToolResultRenderer,
    warn,
    dispose,
  }
}

async function activate(config: Record<string, unknown> = {}) {
  const harness = makeCtx(config)
  const hooks = (await clipboardHistory.activate(harness.ctx)) as unknown as Hooks
  return { ...harness, hooks }
}

const call = (config: Record<string, unknown> = {}) => ({ config })

afterEach(() => {
  jest.useRealTimers()
})

describe("clipboard-history (built-in)", () => {
  it("registers three tools, the result card, and one declared slash command", async () => {
    const { tools, definitions, registerToolResultRenderer, dispose } = await activate()
    expect(Object.keys(tools).sort()).toEqual([
      "clipboard_history_add",
      "clipboard_history_clear",
      "clipboard_history_list",
    ])
    expect(registerToolResultRenderer).toHaveBeenCalledWith(
      "clipboard_history_list",
      expect.any(Function)
    )
    expect((clipboardHistory.manifest as { commands?: unknown[] }).commands).toHaveLength(1)
    // Wiping the user's history needs approval; none of the tools touch files.
    expect(definitions.clipboard_history_clear.requiresApproval).toBe(true)
    for (const def of Object.values(definitions)) expect(def.access).toBeUndefined()
    await dispose()
  })

  it("declares least-privilege permissions and a truthful browser posture", () => {
    const manifest = clipboardHistory.manifest
    expect(manifest.permissions).toEqual(["clipboard:read", "extension:ui"])
    expect(manifest.runtimeCompatibility?.browser).toMatchObject({ availability: "degraded" })
    expect(manifest.runtimeCompatibility?.browser?.reason).toEqual(expect.any(String))
  })

  it("clipboard_history_add stores entries in the secure buffer", async () => {
    const { tools, secureStore, dispose } = await activate()
    await expect(tools.clipboard_history_add({ text: "alpha" }, call())).resolves.toEqual({
      ok: true,
      added: true,
      persisted: true,
    })
    await tools.clipboard_history_add({ text: "beta" }, call())
    expect((secureStore.get("buffer") as ClipboardEntry[]).map((e) => e.text)).toEqual([
      "alpha",
      "beta",
    ])
    await dispose()
  })

  it("rejects an empty add with an actionable error", async () => {
    const { tools, dispose } = await activate()
    await expect(tools.clipboard_history_add({}, call())).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/text/),
    })
    await dispose()
  })

  it("does not push duplicate consecutive entries", async () => {
    const { tools, dispose } = await activate()
    await tools.clipboard_history_add({ text: "alpha" }, call())
    const second = (await tools.clipboard_history_add({ text: "alpha" }, call())) as {
      added: boolean
    }
    expect(second.added).toBe(false)
    await dispose()
  })

  it("trims the buffer to the per-call maxEntries", async () => {
    const { tools, secureStore, dispose } = await activate()
    for (const text of ["a", "b", "c"]) {
      await tools.clipboard_history_add({ text }, call({ maxEntries: 2 }))
    }
    expect((secureStore.get("buffer") as ClipboardEntry[]).map((e) => e.text)).toEqual(["b", "c"])
    await dispose()
  })

  it("privacy mode keeps the latest entry in memory only, read from the live call config", async () => {
    // Activated with privacy OFF — the call config is what counts.
    const { tools, secureStore, dispose } = await activate({ privacyMode: false })
    const result = await tools.clipboard_history_add(
      { text: "secret" },
      call({ privacyMode: true })
    )
    expect(result).toEqual({ ok: true, added: true, persisted: false })
    expect(secureStore.get("buffer")).toBeUndefined()
    const listed = (await tools.clipboard_history_list({}, call({ privacyMode: true }))) as {
      privacyMode: boolean
      entries: ClipboardEntry[]
    }
    expect(listed.privacyMode).toBe(true)
    expect(listed.entries.map((e) => e.text)).toEqual(["secret"])
    await dispose()
  })

  it("clear empties the persisted buffer and the in-memory latest", async () => {
    const { tools, secureStore, dispose } = await activate()
    await tools.clipboard_history_add({ text: "x" }, call())
    await tools.clipboard_history_add({ text: "y" }, call({ privacyMode: true }))
    await tools.clipboard_history_clear({}, call())
    expect(secureStore.get("buffer")).toEqual([])
    const listed = (await tools.clipboard_history_list({}, call())) as { entries: unknown[] }
    expect(listed.entries).toEqual([])
    await dispose()
  })

  it("the declared command answers in chat with localized empty and list messages", async () => {
    const { hooks, tools, dispose } = await activate()
    expect(await hooks.onCommand("not-mine", [])).toBe(false)
    await expect(hooks.onCommand("clipboard-history", [])).resolves.toEqual({
      handled: true,
      message: "Clipboard history is empty.",
    })
    await tools.clipboard_history_add({ text: "first" }, call())
    await tools.clipboard_history_add({ text: "has `code` and [a](link)" }, call())
    const result = (await hooks.onCommand("clipboard-history", [])) as {
      handled: boolean
      message: string
    }
    expect(result.handled).toBe(true)
    expect(result.message).toContain("Recent clipboard entries (2 of 2, newest first):")
    // Newest first, and untrusted clipboard text stays inside a code span.
    expect(result.message).toContain("1. just now — `` has `code` and [a](link) ``")
    expect(result.message).toContain("2. just now — ` first `")
    await dispose()
  })

  it("polls through ctx.clipboard.readText and persists the capture", async () => {
    jest.useFakeTimers()
    const { readText, secureStore, dispose } = await activate({ pollIntervalMs: 1000 })
    readText.mockResolvedValue("desktop copied text")
    await jest.advanceTimersByTimeAsync(1000)
    expect(readText).toHaveBeenCalled()
    const buffer = secureStore.get("buffer") as ClipboardEntry[] | undefined
    expect(buffer?.some((e) => e.text === "desktop copied text")).toBe(true)
    await dispose()
  })

  it("restarts the poller on a config change and stops it on dispose", async () => {
    jest.useFakeTimers()
    const { hooks, readText, dispose } = await activate({ pollIntervalMs: 0 })
    await jest.advanceTimersByTimeAsync(5000)
    expect(readText).not.toHaveBeenCalled()
    hooks.onConfigChange({ pollIntervalMs: 2000 })
    await jest.advanceTimersByTimeAsync(2000)
    expect(readText).toHaveBeenCalledTimes(1)
    await dispose()
    await jest.advanceTimersByTimeAsync(10_000)
    expect(readText).toHaveBeenCalledTimes(1)
  })

  it("logs a failing poll once instead of on every tick", async () => {
    jest.useFakeTimers()
    const { readText, warn, dispose } = await activate({ pollIntervalMs: 1000 })
    readText.mockRejectedValue(new Error("Document is not focused"))
    await jest.advanceTimersByTimeAsync(3000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/poll failed: Document is not focused/))
    await dispose()
  })
})

describe("clear, polling and adds share one order", () => {
  const texts = (entries: unknown) => (entries as ClipboardEntry[]).map((entry) => entry.text)
  const listed = async (tools: Record<string, ToolExecute>, config = {}) =>
    texts(((await tools.clipboard_history_list({}, call(config))) as { entries: unknown }).entries)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it("a clear returns while an add is still reading, and the add writes nothing back", async () => {
    const { tools, secureStore, getSecure, dispose } = await activate()
    await tools.clipboard_history_add({ text: "OLD" }, call())
    const read = Promise.withResolvers<void>()
    getSecure.mockImplementationOnce(async (k) => {
      const snapshot = secureStore.get(k)
      await read.promise
      return snapshot
    })
    const slow = tools.clipboard_history_add({ text: "SLOW" }, call())
    await flush()
    await tools.clipboard_history_clear({}, call())
    expect(await listed(tools)).toEqual([])
    const next = tools.clipboard_history_add({ text: "NEXT" }, call())
    read.resolve()
    await expect(slow).resolves.toEqual({ ok: true, added: false, persisted: false })
    await expect(next).resolves.toMatchObject({ added: true })
    expect(texts(secureStore.get("buffer"))).toEqual(["NEXT"])
    await dispose()
  })

  it("a clear lands after a write in flight", async () => {
    const { tools, secureStore, setSecure, dispose } = await activate()
    const write = Promise.withResolvers<void>()
    setSecure.mockImplementationOnce(async (k, v) => {
      await write.promise
      secureStore.set(k, v)
    })
    const slow = tools.clipboard_history_add({ text: "SLOW" }, call())
    await flush()
    const queued = tools.clipboard_history_add({ text: "QUEUED" }, call())
    const clear = tools.clipboard_history_clear({}, call())
    await flush()
    write.resolve()
    await Promise.all([slow, queued, clear])
    expect(secureStore.get("buffer")).toEqual([])
    expect(await listed(tools)).toEqual([])
    await dispose()
  })

  it("keeps every one of several concurrent adds, in order", async () => {
    const { tools, dispose } = await activate()
    await Promise.all(["a", "b", "c"].map((text) => tools.clipboard_history_add({ text }, call())))
    expect(await listed(tools)).toEqual(["a", "b", "c"])
    await dispose()
  })

  it("a failed write is reported to its caller and does not block later ones", async () => {
    const { tools, setSecure, dispose } = await activate()
    setSecure.mockRejectedValueOnce(new Error("quota"))
    await expect(tools.clipboard_history_add({ text: "a" }, call())).rejects.toThrow("quota")
    await expect(tools.clipboard_history_add({ text: "b" }, call())).resolves.toMatchObject({
      persisted: true,
    })
    expect(await listed(tools)).toEqual(["b"])
    await dispose()
  })

  it("a clear discards a poll in flight and is not undone by the next tick", async () => {
    jest.useFakeTimers()
    const { tools, readText, secureStore, dispose } = await activate({ pollIntervalMs: 1000 })
    const read = Promise.withResolvers<string>()
    readText.mockReturnValueOnce(read.promise).mockResolvedValue("OLD")
    await jest.advanceTimersByTimeAsync(1000)
    await tools.clipboard_history_clear({}, call())
    read.resolve("OLD")
    // The text is still on the clipboard when the poller looks again.
    await jest.advanceTimersByTimeAsync(3000)
    expect(secureStore.get("buffer")).toEqual([])
    readText.mockResolvedValue("COPIED LATER")
    await jest.advanceTimersByTimeAsync(1000)
    expect(texts(secureStore.get("buffer"))).toEqual(["COPIED LATER"])
    await dispose()
  })

  it("a poll that outlives the plugin writes nothing", async () => {
    jest.useFakeTimers()
    const { readText, setSecure, dispose } = await activate({ pollIntervalMs: 1000 })
    const read = Promise.withResolvers<string>()
    readText.mockReturnValueOnce(read.promise)
    await jest.advanceTimersByTimeAsync(1000)
    await dispose()
    read.resolve("LATE")
    await jest.advanceTimersByTimeAsync(0)
    expect(setSecure).not.toHaveBeenCalled()
  })

  it("drops the in-memory entry when privacy mode ends, in the list and the command", async () => {
    const { tools, hooks, dispose } = await activate()
    await tools.clipboard_history_add({ text: "OLD" }, call())
    hooks.onConfigChange({ privacyMode: true })
    await tools.clipboard_history_add({ text: "PRIVATE" }, call({ privacyMode: true }))
    expect(await listed(tools, { privacyMode: true })).toEqual(["OLD", "PRIVATE"])
    hooks.onConfigChange({ privacyMode: false })
    await tools.clipboard_history_add({ text: "NEW" }, call())
    expect(await listed(tools)).toEqual(["OLD", "NEW"])
    const { message } = (await hooks.onCommand("clipboard-history", [])) as { message: string }
    expect(message).toContain("1. just now — ` NEW `\n2. just now — ` OLD `")
    expect(message).not.toContain("PRIVATE")
    // Privacy mode starts empty the next time.
    expect(await listed(tools, { privacyMode: true })).toEqual(["OLD", "NEW"])
    await dispose()
  })

  it.each(["polled in privacy mode", "read when privacy mode ends"])(
    "never persists text %s that is still on the clipboard afterwards",
    async (timing) => {
      jest.useFakeTimers()
      const config = { pollIntervalMs: 1000, privacyMode: true }
      const { hooks, readText, setSecure, dispose } = await activate(config)
      const read = Promise.withResolvers<string>()
      readText.mockReturnValueOnce(read.promise).mockResolvedValue("PRIVATE")
      if (timing === "polled in privacy mode") read.resolve("PRIVATE")
      await jest.advanceTimersByTimeAsync(1000)
      hooks.onConfigChange({ ...config, privacyMode: false })
      read.resolve("PRIVATE")
      await jest.advanceTimersByTimeAsync(3000)
      expect(setSecure).not.toHaveBeenCalled()
      await dispose()
    }
  )
})

describe("normalizeConfig", () => {
  it("applies defaults and raises a sub-second poll interval to the rate-limit floor", () => {
    expect(normalizeConfig(undefined)).toEqual({
      maxEntries: 50,
      privacyMode: false,
      pollIntervalMs: 0,
    })
    expect(normalizeConfig({ pollIntervalMs: 10, maxEntries: 0 })).toEqual({
      maxEntries: 50,
      privacyMode: false,
      pollIntervalMs: MIN_POLL_INTERVAL_MS,
    })
  })
})

describe("toCodeSpan", () => {
  it("fences with one more backtick than the longest run inside", () => {
    expect(toCodeSpan("plain")).toBe("` plain `")
    expect(toCodeSpan("a ``b`` c")).toBe("``` a ``b`` c ```")
  })
})
