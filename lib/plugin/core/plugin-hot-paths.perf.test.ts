/**
 * Deterministic micro-benchmarks and regression ceilings for the plugin and
 * extension hot paths hardened in the 2026-11-29 performance audit (D1–D8).
 *
 * Ceilings are intentionally generous enough to avoid CI jitter while still
 * catching O(N^2) regressions, unbounded ring growth, unbatched DOM style
 * flushes, or oversized payload leaks.
 */

import { performance } from "perf_hooks"
import type { PluginRow } from "@/lib/db/plugin-types"
import {
  buildAggregations,
  buildLocalizedMap,
  buildView,
  filterAndSortPlugins,
} from "@/hooks/plugins/use-plugins"
import { DEFAULT_PLUGIN_FILTERS } from "@/stores/plugins"
import { MessageBus } from "@/lib/plugin/messaging/message-bus"
import { createPermissionGuard } from "@/lib/plugin/security/permission-guard"
import {
  batchDecorationCssUpdates,
  buildDecorationStyles,
  installDecorationCss,
  __resetDecorationCssForTesting,
} from "@/lib/plugin/vscode-shim/decoration-styles"
import {
  MAX_WEBVIEW_STATE_BYTES,
  __resetWebviewsForTesting,
  getWebviewState,
  setWebviewState,
} from "@/lib/plugin/registries/webview-registry"
import { encodeNodePluginValue, reviveNodePluginValue } from "@/lib/plugin/launcher/launchPluginJs"

function makeSyntheticPlugins(count: number): PluginRow[] {
  const sources = ["builtin", "marketplace", "local", "git"] as const
  const caps = ["tools", "commands", "themes", "hooks", "modes", "providers"] as const
  return Array.from({ length: count }, (_, i) => ({
    id: `acme.plugin-${String(i).padStart(4, "0")}`,
    name: `Plugin ${i} ${i % 7 === 0 ? "Searchable" : "Utility"}`,
    version: `1.${i % 10}.0`,
    status: i % 13 === 0 ? "error" : "enabled",
    source: sources[i % sources.length],
    type: "frontend",
    enabled: i % 5 !== 0,
    capabilities: [caps[i % caps.length], caps[(i + 2) % caps.length]],
    path: `/plugins/acme.plugin-${i}`,
    manifest: {
      id: `acme.plugin-${String(i).padStart(4, "0")}`,
      nameKey: "manifest.name",
      description: `Synthetic plugin number ${i} for hot-path benchmarking`,
      author: { name: `Publisher ${i % 15}` },
      keywords: ["bench", `tag-${i % 20}`, i % 3 === 0 ? "search" : "core"],
      permissions: ["clipboard:read", "network:fetch"],
      i18n: {
        locales: {
          en: { "manifest.name": `Plugin ${i}` },
          "zh-CN": { "manifest.name": `插件 ${i}` },
        },
      },
    },
    createdAt: i * 1000,
    updatedAt: i * 1000,
    lastUsedAt: (count - i) * 500,
  }))
}

describe("plugin hot-path performance ceilings", () => {
  afterEach(() => {
    __resetDecorationCssForTesting()
    __resetWebviewsForTesting()
  })

  it("filters 500 plugins across 50 keystrokes with decoupled aggregations and localization", () => {
    const rows = makeSyntheticPlugins(500)
    const queries = Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? "searchable" : "plugin 4"))

    // Warm up V8 JIT before timing both strategies.
    for (let i = 0; i < 5; i += 1) {
      buildView(rows, { ...DEFAULT_PLUGIN_FILTERS, query: "searchable" }, "zh-CN")
    }

    const naiveStart = performance.now()
    let naiveMatchedCount = 0
    for (const q of queries) {
      naiveMatchedCount += buildView(rows, { ...DEFAULT_PLUGIN_FILTERS, query: q }, "zh-CN")
        .filtered.length
    }
    const naiveMs = performance.now() - naiveStart

    const decoupledStart = performance.now()
    const aggregations = buildAggregations(rows)
    const localized = buildLocalizedMap(aggregations.all, "zh-CN")
    let matchedCount = 0
    for (const q of queries) {
      matchedCount += filterAndSortPlugins(
        aggregations.all,
        { ...DEFAULT_PLUGIN_FILTERS, query: q },
        localized,
        "zh-CN"
      ).length
    }
    const decoupledMs = performance.now() - decoupledStart

    expect(matchedCount).toBe(naiveMatchedCount)
    expect(matchedCount).toBeGreaterThan(0)
    expect(decoupledMs).toBeLessThan(1500)
    expect(decoupledMs).toBeLessThanOrEqual(naiveMs + 25)
    console.info(
      `[perf] plugin-view 50x500 filter: decoupled=${decoupledMs.toFixed(2)}ms naive=${naiveMs.toFixed(2)}ms`
    )
  })

  it("dispatches 2,000 MessageBus events across exact and regex listeners within budget", () => {
    const bus = new MessageBus({ enableLogging: false })
    let received = 0
    for (let i = 0; i < 10; i += 1) {
      bus.on(`plugin.bench.topic-${i % 5}`, () => {
        received += 1
      })
      bus.on(/^plugin\.bench\./, () => {
        received += 1
      })
    }

    const start = performance.now()
    for (let i = 0; i < 2000; i += 1) {
      bus.emitFromPlugin("bench-plugin", `plugin.bench.topic-${i % 5}`, { seq: i })
    }
    const elapsedMs = performance.now() - start

    // Each emit hits 2 exact listeners + 10 regex listeners = 12 callbacks.
    expect(received).toBe(2000 * 12)
    expect(elapsedMs).toBeLessThan(1000)
    console.info(
      `[perf] message-bus 2000 emits x 12 listeners: ${elapsedMs.toFixed(2)}ms (${received} deliveries)`
    )
  })

  it("executes 10,000 PermissionGuard checks quickly while keeping the audit ring bounded", () => {
    const guard = createPermissionGuard({
      auditEnabled: true,
      maxAuditEntries: 500,
      confirmDangerousByDefault: false,
    })
    guard.registerPlugin("bench.plugin", ["clipboard:read", "settings:read"])

    const start = performance.now()
    let allowed = 0
    for (let i = 0; i < 10_000; i += 1) {
      if (guard.check("bench.plugin", "clipboard:read")) allowed += 1
    }
    const elapsedMs = performance.now() - start

    expect(allowed).toBe(10_000)
    expect(guard.getAuditLog().length).toBeLessThanOrEqual(500)
    expect(elapsedMs).toBeLessThan(1000)
    console.info(`[perf] permission-guard 10000 checks: ${elapsedMs.toFixed(2)}ms`)
  })

  it("batches 100 VS Code decoration CSS installs into a single <style> DOM write", () => {
    let textContentWrites = 0
    let currentCss = ""
    const fakeStyle = {
      id: "",
      get textContent() {
        return currentCss
      },
      set textContent(val: string) {
        textContentWrites += 1
        currentCss = val
      },
    }
    let mountedStyle: typeof fakeStyle | null = null
    const prevDocument = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      getElementById: (id: string) =>
        mountedStyle && mountedStyle.id === id ? mountedStyle : null,
      createElement: () => fakeStyle,
      head: {
        appendChild: (el: typeof fakeStyle) => {
          mountedStyle = el
          return el
        },
      },
    }

    try {
      const start = performance.now()
      batchDecorationCssUpdates(() => {
        for (let i = 0; i < 100; i += 1) {
          const built = buildDecorationStyles(`dec-${i}`, {
            color: "#00ff88",
            backgroundColor: "rgba(0, 0, 0, 0.2)",
            border: "1px solid #333; } body { display: none",
          })
          // Injection payload is stripped during sanitization.
          expect(built.css).not.toContain("display: none")
          installDecorationCss(`dec-${i}`, built.css)
        }
      })
      const elapsedMs = performance.now() - start

      expect(textContentWrites).toBe(1)
      expect(currentCss).toContain("dec-0")
      expect(currentCss).toContain("dec-99")
      expect(elapsedMs).toBeLessThan(500)
      console.info(
        `[perf] vscode-decorations 100 installs batched: ${elapsedMs.toFixed(2)}ms (DOM writes=${textContentWrites})`
      )
    } finally {
      __resetDecorationCssForTesting()
      ;(globalThis as { document?: unknown }).document = prevDocument
    }
  })

  it("enforces the 1 MiB webview state ceiling while keeping normal writes sub-millisecond", () => {
    const start = performance.now()
    for (let i = 0; i < 500; i += 1) {
      expect(setWebviewState("bench:view", { step: i, items: ["a", "b", "c"] })).toBe(true)
    }
    const elapsedMs = performance.now() - start

    const oversized = { blob: "x".repeat(MAX_WEBVIEW_STATE_BYTES + 1024) }
    expect(setWebviewState("bench:view", oversized)).toBe(false)
    expect(getWebviewState("bench:view")).toEqual({ step: 499, items: ["a", "b", "c"] })
    expect(elapsedMs).toBeLessThan(500)
    console.info(`[perf] webview-state 500 writes + cap check: ${elapsedMs.toFixed(2)}ms`)
  })

  it("roundtrips 2,000 Node resident-host wire values with callback proxies within budget", () => {
    const sample = {
      id: "job-1",
      nested: { flags: [true, false, null], count: 42, tags: ["a", "b", "c"], undef: undefined },
      onDone: () => "ok",
    }
    let nextCb = 0
    let createdCallbacks = 0

    const start = performance.now()
    for (let i = 0; i < 2000; i += 1) {
      const encoded = encodeNodePluginValue(sample, () => ({ $callback: `cb-${++nextCb}` }))
      const revived = reviveNodePluginValue(
        encoded,
        async (id) => id,
        undefined,
        () => {
          createdCallbacks += 1
        }
      ) as {
        id: string
        nested: { count: number; tags: string[]; undef: unknown }
        onDone: () => Promise<unknown>
      }
      if (i === 0) {
        expect(revived.nested.count).toBe(42)
        expect(revived.nested.tags).toEqual(["a", "b", "c"])
        expect(revived.nested.undef).toBeUndefined()
        expect(typeof revived.onDone).toBe("function")
      }
    }
    const elapsedMs = performance.now() - start

    expect(createdCallbacks).toBe(2000)
    expect(elapsedMs).toBeLessThan(1000)
    console.info(`[perf] node-host 2000 wire value roundtrips: ${elapsedMs.toFixed(2)}ms`)
  })
})
