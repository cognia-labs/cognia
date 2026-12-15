import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  checkPerformanceBudget,
  measureEsmChunkClosure,
  measureSdkLifecycle,
  percentile,
  relativeImportsOf,
  resolvePerformanceFiles,
  summarizeLifecycleSamples,
} from "./check-performance-budget.mjs"

const COMMITTED_BASELINE = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../contract/performance-baseline.json"),
    "utf8"
  )
)

function withDist(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "plugin-sdk-performance-"))
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), content)
    }
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const baseline = {
  budgets: { latencyRegressionRatio: 0.05, chunkRegressionRatio: 0.02 },
  lifecycle: {
    boot: { p50Ms: 10, p95Ms: 20 },
    activate: { p50Ms: 30, p95Ms: 40 },
  },
  chunk: { rawBytes: 1000, gzipBytes: 500 },
}

describe("plugin performance budget", () => {
  test("benchmarks registration, exchange and disposal, excluding warm-up cycles", async () => {
    const events = []
    let clock = 0
    const sdk = {
      parseManifest(text) {
        events.push("manifest")
        clock += events.length === 1 ? 1000 : 1
        return JSON.parse(text)
      },
      createTestPluginMesh() {
        let methods
        return {
          addPlugin({ pluginId }) {
            events.push(pluginId)
            clock++
            return {
              ctx: {
                events: {
                  ipc: {
                    expose: (handlers) => {
                      methods = handlers
                    },
                    call: (_id, name, args) => methods[name](...args),
                  },
                },
              },
            }
          },
          async disposeAll() {
            events.push("dispose")
            clock++
          },
        }
      },
    }
    const lifecycle = await measureSdkLifecycle(sdk, {
      warmup: 1,
      samples: 2,
      batch: 2,
      now: () => clock,
    })
    assert.deepEqual(lifecycle, { sdkRoundTrip: { p50Ms: 4, p95Ms: 4 } })
    assert.equal(events.length, 20)
    assert.deepEqual(events.slice(0, 4), [
      "manifest",
      "bench-provider",
      "bench-consumer",
      "dispose",
    ])
    assert.deepEqual(Object.keys(lifecycle), Object.keys(COMMITTED_BASELINE.lifecycle))
    assert.ok(
      checkPerformanceBudget(COMMITTED_BASELINE, {
        lifecycle,
        chunk: COMMITTED_BASELINE.chunk,
      }).some((message) => message.startsWith("sdkRoundTrip.p95Ms"))
    )
  })
  test("calculates stable nearest-rank percentiles", () => {
    assert.equal(percentile([4, 1, 3, 2], 0.5), 2)
    assert.deepEqual(summarizeLifecycleSamples({ boot: [4, 1, 3, 2] }), {
      boot: { p50Ms: 2, p95Ms: 4 },
    })
  })

  test("accepts measurements at the configured limits", () => {
    assert.deepEqual(
      checkPerformanceBudget(baseline, {
        lifecycle: {
          boot: { p50Ms: 10.5, p95Ms: 21 },
          activate: { p50Ms: 31.5, p95Ms: 42 },
        },
        chunk: { rawBytes: 1020, gzipBytes: 510 },
      }),
      []
    )
  })

  test("reports regressions and missing lifecycle phases", () => {
    assert.deepEqual(
      checkPerformanceBudget(baseline, {
        lifecycle: { boot: { p50Ms: 11, p95Ms: 22 } },
        chunk: { rawBytes: 1021, gzipBytes: 511 },
      }),
      [
        "boot.p50Ms 11ms exceeds 10.500ms",
        "boot.p95Ms 22ms exceeds 21.000ms",
        "missing lifecycle phase activate",
        "chunk.rawBytes 1021 exceeds 1020",
        "chunk.gzipBytes 511 exceeds 510",
      ]
    )
  })

  test("accepts a candidate with the default baseline or an explicit pair", () => {
    assert.deepEqual(resolvePerformanceFiles(["candidate.json"], "/repo", "/default.json"), {
      baselinePath: "/default.json",
      candidatePath: "/repo/candidate.json",
    })
    assert.deepEqual(
      resolvePerformanceFiles(["baseline.json", "candidate.json"], "/repo", "/default.json"),
      {
        baselinePath: "/repo/baseline.json",
        candidatePath: "/repo/candidate.json",
      }
    )
    assert.throws(
      () => resolvePerformanceFiles([], "/repo", "/default.json"),
      /\[baseline\.json\] <candidate\.json>/
    )
  })

  test("rejects an empty candidate and any measurement it does not carry (audit F18)", () => {
    assert.deepEqual(checkPerformanceBudget(baseline, {}), [
      "missing lifecycle phase boot",
      "missing lifecycle phase activate",
      "missing chunk.rawBytes",
      "missing chunk.gzipBytes",
    ])
    assert.deepEqual(checkPerformanceBudget(COMMITTED_BASELINE, { lifecycle: {}, chunk: {} }), [
      "missing lifecycle phase sdkRoundTrip",
      "missing chunk.rawBytes",
      "missing chunk.gzipBytes",
    ])
    assert.deepEqual(
      checkPerformanceBudget(baseline, {
        lifecycle: { boot: { p50Ms: 10 }, activate: { p50Ms: 30, p95Ms: Number.NaN } },
        chunk: { rawBytes: 0, gzipBytes: 500 },
      }),
      ["missing boot.p95Ms", "missing activate.p95Ms", "missing chunk.rawBytes"]
    )
  })

  test("measures each imported ESM chunk once", () => {
    withDist(
      {
        "index.js": 'import "./shared.js"; export const x = 1\n',
        "context.js": 'export { x } from "./shared.js"\n',
        "browser.js": "export const browser = true\n",
        "shared.js": "export const x = 1\n",
      },
      (dir) => {
        const measured = measureEsmChunkClosure(dir)
        assert.deepEqual(measured.files, ["browser.js", "context.js", "index.js", "shared.js"])
        assert.equal(measured.rawBytes, 120)
        assert.ok(measured.gzipBytes > 0)
      }
    )
  })

  test("follows side-effect imports, re-exports, dynamic imports and subdirectories", () => {
    assert.deepEqual(
      relativeImportsOf(
        [
          'import "./side.js"',
          'import x from "./a.js"',
          'export * from "./chunks/b.js"',
          'const lazy = () => import("../c.js")',
          '// import "./comment.js"',
          "const text = 'import \"./string.js\"'",
          'import { object } from "valibot"',
        ].join("\n")
      ),
      ["./side.js", "./a.js", "./chunks/b.js", "../c.js"]
    )
    withDist(
      {
        "index.js": 'import "./chunks/side.js"\n',
        "context.js": "export {}\n",
        "browser.js": 'export const load = () => import("./chunks/lazy.js")\n',
        "chunks/side.js": 'import "./deep.js"\n',
        "chunks/deep.js": "globalThis.registered = true\n",
        "chunks/lazy.js": "export {}\n",
      },
      (dir) => {
        assert.deepEqual(measureEsmChunkClosure(dir).files, [
          "browser.js",
          "chunks/deep.js",
          "chunks/lazy.js",
          "chunks/side.js",
          "context.js",
          "index.js",
        ])
      }
    )
  })

  test("counts a 730,135-byte side-effect closure in full and fails the budget (audit A15)", () => {
    const entry = 'import "./heavy.js"\n'
    withDist(
      {
        "index.js": entry,
        "context.js": "",
        "browser.js": "",
        "heavy.js": "x".repeat(730_135 - entry.length),
      },
      (dir) => {
        const chunk = measureEsmChunkClosure(dir)
        assert.equal(chunk.rawBytes, 730_135)
        assert.ok(
          checkPerformanceBudget(COMMITTED_BASELINE, { lifecycle: {}, chunk }).includes(
            "chunk.rawBytes 730135 exceeds 711290"
          )
        )
      }
    )
  })

  test("refuses an import that leaves the build output", () => {
    withDist(
      { "index.js": 'import "../outside.js"\n', "context.js": "", "browser.js": "" },
      (dir) =>
        assert.throws(() => measureEsmChunkClosure(dir), /imports \.\.\/outside\.js, outside/)
    )
  })
})
