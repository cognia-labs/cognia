/**
 * @jest-environment jsdom
 */

import type { Plugin } from "@cognia/plugin-contract/types/plugin/index"
import {
  APP_WATCH_SOURCE,
  FILE_CHANGE_EVENT,
  isInstallSwap,
  resolveWatchedPluginId,
  startPluginFileWatch,
  watchEligibility,
  type PluginFileChangePayload,
  type PluginFileWatchDependencies,
} from "./file-watch"

function plugin(overrides: {
  id: string
  source?: Plugin["source"]
  type?: Plugin["manifest"]["type"]
  path?: string
}): Plugin {
  return {
    manifest: {
      id: overrides.id,
      name: overrides.id,
      version: "1.0.0",
      type: overrides.type ?? "frontend",
    },
    status: "enabled",
    source: overrides.source ?? "dev",
    path: overrides.path ?? `/plugins/${overrides.id}`,
    config: {},
  } as unknown as Plugin
}

interface Harness {
  deps: PluginFileWatchDependencies
  emit: (payload: PluginFileChangePayload) => void
  started: string[][]
  stopped: number
  reloads: Array<{ pluginId: string; attempt: number }>
  recorded: Parameters<PluginFileWatchDependencies["record"]>[0][]
  unlistened: number
}

function harness(reload?: PluginFileWatchDependencies["reload"]): Harness {
  const started: string[][] = []
  const reloads: Harness["reloads"] = []
  const recorded: Harness["recorded"] = []
  let handler: ((payload: PluginFileChangePayload) => void) | undefined
  const state = { stopped: 0, unlistened: 0 }
  const deps: PluginFileWatchDependencies = {
    isDesktop: () => true,
    startWatch: async (paths) => {
      started.push(paths)
    },
    stopWatch: async () => {
      state.stopped += 1
    },
    listen: async (event, h) => {
      expect(event).toBe(FILE_CHANGE_EVENT)
      handler = h
      return () => {
        state.unlistened += 1
      }
    },
    reload:
      reload ??
      (async (pluginId, attempt) => {
        reloads.push({ pluginId, attempt })
        return { ok: true, pluginId } as never
      }),
    devFolders: () => [],
    syncDevFolder: async () => undefined,
    unpackedSources: async () => [],
    syncUnpackedSource: async () => undefined,
    record: (entry) => {
      recorded.push(entry)
    },
    now: () => 1000,
    debounceMs: 10,
    sessionId: "app-watch:test",
  }
  return {
    deps,
    emit: (payload) => handler?.(payload),
    started,
    get stopped() {
      return state.stopped
    },
    get unlistened() {
      return state.unlistened
    },
    reloads,
    recorded,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30))

describe("watchEligibility", () => {
  it("watches a locally-sourced frontend plugin", () => {
    expect(watchEligibility(plugin({ id: "a" }), true)).toEqual({ watchable: true })
  })

  it("watches python, whose on-disk source is what the host runs", () => {
    expect(watchEligibility(plugin({ id: "a", type: "python" }), true)).toEqual({ watchable: true })
  })

  it.each(["wasm", "vscode-extension"] as const)(
    "reports %s as needing a build the app cannot do",
    (type) => {
      expect(watchEligibility(plugin({ id: "a", type }), true)).toEqual({
        watchable: false,
        reason: "needs-build",
      })
    }
  )

  it("reports a marketplace plugin as having no source tree", () => {
    expect(watchEligibility(plugin({ id: "a", source: "marketplace" }), true)).toEqual({
      watchable: false,
      reason: "not-local-source",
    })
  })

  it("reports the whole feature as desktop-only off Tauri", () => {
    expect(watchEligibility(plugin({ id: "a" }), false)).toEqual({
      watchable: false,
      reason: "desktop-required",
    })
  })
})

describe("resolveWatchedPluginId", () => {
  const roots = [
    { pluginId: "demo", root: "/plugins/demo" },
    { pluginId: "demo-extra", root: "/plugins/demo-extra" },
    { pluginId: "nested", root: "/plugins/demo/nested" },
  ]

  it("matches a file under a root", () => {
    expect(resolveWatchedPluginId(roots, "/plugins/demo/src/index.js")).toBe("demo")
  })

  it("prefers the longest matching root so a nested plugin wins", () => {
    expect(resolveWatchedPluginId(roots, "/plugins/demo/nested/main.js")).toBe("nested")
  })

  it("does not credit a plugin whose id is a prefix of another", () => {
    // The old resolver fell back to `path.includes(pluginId)`, which
    // attributed every `demo-extra` edit to `demo`.
    expect(resolveWatchedPluginId(roots, "/plugins/demo-extra/src/index.js")).toBe("demo-extra")
  })

  it("returns null for a path outside every root", () => {
    expect(resolveWatchedPluginId(roots, "/somewhere/else/index.js")).toBeNull()
  })

  it("handles Windows separators", () => {
    expect(
      resolveWatchedPluginId(
        [{ pluginId: "demo", root: "C:\\plugins\\demo" }],
        "C:\\plugins\\demo\\a.js"
      )
    ).toBe("demo")
  })
})

describe("startPluginFileWatch", () => {
  it("watches only the eligible plugins and reports which", async () => {
    const h = harness()
    const handle = await startPluginFileWatch(
      [
        plugin({ id: "ok" }),
        plugin({ id: "built", type: "wasm" }),
        plugin({ id: "store", source: "marketplace" }),
      ],
      h.deps
    )
    expect(handle.watchedPluginIds).toEqual(["ok"])
    expect(h.started).toEqual([["/plugins/ok"]])
    await handle.stop()
  })

  it("starts no watcher and needs no teardown when nothing is eligible", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "built", type: "wasm" })], h.deps)
    expect(handle.watchedPluginIds).toEqual([])
    expect(h.started).toEqual([])
    await handle.stop()
    expect(h.stopped).toBe(0)
  })

  it("watches a Dev Mode folder instead of the install, and syncs it before reloading", async () => {
    const h = harness()
    const order: string[] = []
    h.deps.devFolders = () => [{ path: "/dev/acme", pluginId: "acme" }]
    h.deps.syncDevFolder = async (path) => {
      order.push(`sync ${path}`)
    }
    const reload = h.deps.reload
    h.deps.reload = async (pluginId, attempt, sessionId) => {
      order.push(`reload ${pluginId}`)
      return reload(pluginId, attempt, sessionId)
    }
    const handle = await startPluginFileWatch(
      [plugin({ id: "acme", path: "/plugins/acme" }), plugin({ id: "ok" })],
      h.deps
    )
    expect(h.started).toEqual([["/dev/acme", "/plugins/ok"]])
    expect(handle.watchedPluginIds).toEqual(["acme", "ok"])
    // The install changing (the sync writing it) is not a reason to reload.
    h.emit({ type: "modify", path: "/plugins/acme/index.js", timestamp: 1 })
    h.emit({ type: "modify", path: "/dev/acme/index.js", timestamp: 2 })
    await flush()
    expect(order).toEqual(["sync /dev/acme", "reload acme"])
    // An installed-only plugin reloads without a sync.
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 3 })
    await flush()
    expect(order).toEqual(["sync /dev/acme", "reload acme", "reload ok"])
    await handle.stop()
  })

  it("records a failed sync as a failed reload, without reloading stale files", async () => {
    const h = harness()
    h.deps.devFolders = () => [{ path: "/dev/acme", pluginId: "acme" }]
    h.deps.syncDevFolder = async () => {
      throw new Error("plugin.json is invalid")
    }
    const handle = await startPluginFileWatch([], h.deps)
    h.emit({ type: "modify", path: "/dev/acme/plugin.json", timestamp: 1 })
    await flush()
    expect(h.reloads).toEqual([])
    expect(h.recorded.at(-1)).toEqual(
      expect.objectContaining({
        pluginId: "acme",
        status: "failed",
        note: "plugin.json is invalid",
      })
    )
    await handle.stop()
  })

  it("debounces a burst of saves into one reload", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    for (let i = 0; i < 5; i++) {
      h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: i })
    }
    await flush()
    expect(h.reloads).toEqual([{ pluginId: "ok", attempt: 1 }])
    await handle.stop()
  })

  it("records the attempt and then the outcome", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await flush()
    expect(h.recorded.map((e) => e.status)).toEqual(["in-progress", "success"])
    expect(h.recorded.every((e) => e.source === APP_WATCH_SOURCE)).toBe(true)
    await handle.stop()
  })

  it("records the failure message when the reload is not verified", async () => {
    const h = harness(
      async () =>
        ({
          ok: false,
          pluginId: "ok",
          error: { message: "activation not proven" },
        }) as never
    )
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await flush()
    expect(h.recorded[1]).toMatchObject({ status: "failed", note: "activation not proven" })
    await handle.stop()
  })

  it("records a thrown reload rather than going silent", async () => {
    // A throw is the watcher failing, not the plugin. Swallowing it would look
    // exactly like a plugin that never changed.
    const h = harness(async () => {
      throw new Error("bridge is gone")
    })
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await flush()
    expect(h.recorded[1]).toMatchObject({ status: "failed", note: "bridge is gone" })
    await handle.stop()
  })

  it("ignores changes outside every watched root", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/elsewhere/index.js", timestamp: 1 })
    await flush()
    expect(h.reloads).toEqual([])
    await handle.stop()
  })

  it("stops listening, drops pending reloads and releases the native watcher", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await handle.stop()
    await flush()
    expect(h.reloads).toEqual([])
    expect(h.unlistened).toBe(1)
    expect(h.stopped).toBe(1)
  })

  it("numbers attempts per plugin", async () => {
    const h = harness()
    const handle = await startPluginFileWatch([plugin({ id: "a" }), plugin({ id: "b" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/a/x.js", timestamp: 1 })
    h.emit({ type: "modify", path: "/plugins/b/x.js", timestamp: 1 })
    await flush()
    h.emit({ type: "modify", path: "/plugins/a/x.js", timestamp: 2 })
    await flush()
    expect(h.reloads).toEqual([
      { pluginId: "a", attempt: 1 },
      { pluginId: "b", attempt: 1 },
      { pluginId: "a", attempt: 2 },
    ])
    await handle.stop()
  })
})

describe("startPluginFileWatch reload overlap", () => {
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  it("never runs two reloads of one plugin at once, and replays a change made mid-reload", async () => {
    const gates = [deferred(), deferred()]
    let running = 0
    let maxRunning = 0
    const calls: number[] = []
    const h = harness(async (pluginId, attempt) => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      calls.push(attempt)
      await gates[calls.length - 1]?.promise
      running -= 1
      return { ok: true, pluginId } as never
    })
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)

    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await flush()
    expect(calls).toEqual([1])

    // Two more saves while the first reload is still running.
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 2 })
    await flush()
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 3 })
    await flush()
    expect(maxRunning).toBe(1)
    expect(calls).toEqual([1])

    gates[0].resolve()
    await flush()
    // Both mid-reload saves collapse into exactly one follow-up reload.
    expect(calls).toEqual([1, 2])
    gates[1].resolve()
    await flush()
    expect(calls).toEqual([1, 2])
    expect(maxRunning).toBe(1)
    await handle.stop()
  })

  it("does not replay a mid-reload change once the watch is stopped", async () => {
    const gate = deferred()
    const calls: number[] = []
    const h = harness(async (pluginId, attempt) => {
      calls.push(attempt)
      await gate.promise
      return { ok: true, pluginId } as never
    })
    const handle = await startPluginFileWatch([plugin({ id: "ok" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 1 })
    await flush()
    h.emit({ type: "modify", path: "/plugins/ok/index.js", timestamp: 2 })
    await flush()
    await handle.stop()
    gate.resolve()
    await flush()
    expect(calls).toEqual([1])
  })

  it("still reloads different plugins in parallel", async () => {
    const gate = deferred()
    const calls: string[] = []
    const h = harness(async (pluginId) => {
      calls.push(pluginId)
      await gate.promise
      return { ok: true, pluginId } as never
    })
    const handle = await startPluginFileWatch([plugin({ id: "a" }), plugin({ id: "b" })], h.deps)
    h.emit({ type: "modify", path: "/plugins/a/x.js", timestamp: 1 })
    h.emit({ type: "modify", path: "/plugins/b/x.js", timestamp: 1 })
    await flush()
    expect(calls).toEqual(["a", "b"])
    gate.resolve()
    await flush()
    await handle.stop()
  })
})

describe("isInstallSwap", () => {
  it("is an event on the install directory itself", () => {
    const root = { root: "/plugins/demo", via: "install" as const }
    expect(isInstallSwap(root, "/plugins/demo")).toBe(true)
    expect(isInstallSwap(root, "/plugins/demo/")).toBe(true)
    expect(isInstallSwap(root, "/plugins/demo/dist/index.js")).toBe(false)
  })

  it("never applies to a folder the author edits", () => {
    expect(isInstallSwap({ root: "/src/demo", via: "unpacked-source" }, "/src/demo")).toBe(false)
    expect(isInstallSwap({ root: "/dev/demo", via: "dev-folder" }, "/dev/demo")).toBe(false)
  })
})

describe("startPluginFileWatch with unpacked and installed plugins", () => {
  it("watches an unpacked plugin in its source folder and reinstalls from it before reloading", async () => {
    const h = harness()
    const order: string[] = []
    let asked: string[] = []
    h.deps.unpackedSources = async (pluginIds) => {
      asked = pluginIds
      return [{ pluginId: "unpacked", sourceDir: "/src/unpacked" }]
    }
    h.deps.syncUnpackedSource = async (pluginId, sourceDir) => {
      order.push(`sync ${pluginId} ${sourceDir}`)
    }
    const reload = h.deps.reload
    h.deps.reload = async (pluginId, attempt, sessionId) => {
      order.push(`reload ${pluginId}`)
      return reload(pluginId, attempt, sessionId)
    }
    const handle = await startPluginFileWatch(
      [
        plugin({ id: "unpacked", source: "local", path: "/plugins/unpacked" }),
        plugin({ id: "installed", source: "local", path: "/plugins/installed" }),
        plugin({ id: "built", type: "wasm" }),
      ],
      h.deps
    )
    // Ineligible plugins are not looked up at all.
    expect(asked).toEqual(["unpacked", "installed"])
    expect(h.started).toEqual([["/src/unpacked", "/plugins/installed"]])
    expect(handle.roots).toEqual([
      { pluginId: "unpacked", root: "/src/unpacked", via: "unpacked-source" },
      { pluginId: "installed", root: "/plugins/installed", via: "install" },
    ])

    h.emit({ type: "modify", path: "/src/unpacked/src/index.ts", timestamp: 1 })
    await flush()
    expect(order).toEqual(["sync unpacked /src/unpacked", "reload unpacked"])

    h.emit({ type: "modify", path: "/plugins/installed/index.js", timestamp: 2 })
    await flush()
    expect(order).toEqual(["sync unpacked /src/unpacked", "reload unpacked", "reload installed"])
    await handle.stop()
  })

  it("records a refused resync as a failed reload and does not reload", async () => {
    const h = harness()
    h.deps.unpackedSources = async () => [{ pluginId: "unpacked", sourceDir: "/src/unpacked" }]
    h.deps.syncUnpackedSource = async () => {
      throw new Error("unpacked changed its permissions or network access")
    }
    const handle = await startPluginFileWatch(
      [plugin({ id: "unpacked", source: "local", path: "/plugins/unpacked" })],
      h.deps
    )
    h.emit({ type: "modify", path: "/src/unpacked/plugin.json", timestamp: 1 })
    await flush()
    expect(h.reloads).toEqual([])
    expect(h.recorded.at(-1)).toMatchObject({
      pluginId: "unpacked",
      status: "failed",
      note: "unpacked changed its permissions or network access",
    })
    await handle.stop()
  })

  it("lets an installer swap the install copy without a second reload", async () => {
    const h = harness()
    const handle = await startPluginFileWatch(
      [plugin({ id: "cli-built", source: "local", path: "/plugins/cli-built" })],
      h.deps
    )
    // What `cognia plugin dev` installing a new build looks like: the staged
    // tree renamed over the plugin directory.
    h.emit({ type: "create", path: "/plugins/cli-built", timestamp: 1 })
    h.emit({ type: "rename", path: "/plugins/cli-built", timestamp: 1 })
    await flush()
    expect(h.reloads).toEqual([])
    // An edit inside the installed copy still reloads.
    h.emit({ type: "modify", path: "/plugins/cli-built/dist/index.js", timestamp: 2 })
    await flush()
    expect(h.reloads).toEqual([{ pluginId: "cli-built", attempt: 1 }])
    await handle.stop()
  })
})
