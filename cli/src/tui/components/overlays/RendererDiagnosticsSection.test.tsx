import React from "react"
import { render } from "@testing-library/react"

import { CliI18nProvider } from "../../i18n"
import type { SampleSummary, TuiRenderDiagnostics } from "../../runtime/render-diagnostics"
import { RendererDiagnosticsSection } from "./RendererDiagnosticsSection"

const summary = (patch: Partial<SampleSummary>): SampleSummary => ({
  count: 1,
  latest: 0,
  p50: 0,
  p95: 0,
  max: 0,
  total: 0,
  ...patch,
})

const unmeasured: TuiRenderDiagnostics = {
  engine: "virtualized",
  renderDurationMs: null,
  resizeDurationMs: null,
  blockCacheHitRate: 0.5,
  visibleBlocks: 3,
  totalBlocks: 12,
  unknownParts: 0,
  input: { echoMs: null, queueDepth: null, handlerMs: null, unechoed: 0, echoTimeoutMs: 2000 },
  phases: {
    markdownMs: null,
    diskReadMs: null,
    terminalWriteMs: null,
    terminalWriteBytes: null,
    terminalDrainMs: null,
  },
  longTasks: {
    monitored: false,
    thresholdMs: 50,
    durationMs: null,
    byPhase: { input: 0, render: 0, markdown: 0, diskRead: 0, terminalWrite: 0, other: 0 },
  },
  capabilities: { graphics: "none", hyperlinks: false, tty: true, color: true },
}

const measured: TuiRenderDiagnostics = {
  ...unmeasured,
  renderDurationMs: summary({ p95: 4.25 }),
  resizeDurationMs: summary({ p95: 31 }),
  unknownParts: 2,
  input: {
    echoMs: summary({ count: 42, p50: 12.34, p95: 40, max: 88.8 }),
    queueDepth: summary({ count: 42, p95: 2, max: 5 }),
    handlerMs: summary({ count: 42, p50: 0.2, p95: 1.5, max: 3 }),
    unechoed: 1,
    echoTimeoutMs: 2000,
  },
  phases: {
    markdownMs: summary({ count: 7, p50: 1, p95: 9.5, max: 15 }),
    diskReadMs: summary({ count: 2, p50: 3, p95: 6, max: 6 }),
    terminalWriteMs: summary({ count: 210, p50: 0.1, p95: 0.4, max: 2.5 }),
    terminalWriteBytes: summary({ count: 210, p95: 6144, max: 20480, total: 1_048_576 }),
    terminalDrainMs: summary({ count: 2, p50: 3, p95: 9, max: 9 }),
  },
  longTasks: {
    monitored: true,
    thresholdMs: 50,
    durationMs: summary({ count: 3, max: 310 }),
    byPhase: { input: 0, render: 0, markdown: 2, diskRead: 0, terminalWrite: 0, other: 1 },
  },
}

function rows(diagnostics: TuiRenderDiagnostics, locale: "en" | "zh-CN" = "en"): string[] {
  const { container } = render(
    <CliI18nProvider locale={locale}>
      <RendererDiagnosticsSection diagnostics={diagnostics} />
    </CliI18nProvider>
  )
  return [...container.querySelectorAll("*")]
    .map((node) => node.textContent ?? "")
    .filter((text, i, all) => text && all.indexOf(text) === i)
}

const row = (lines: string[], label: string) =>
  lines.find((line) => line.startsWith(label) && !line.includes("\n")) ?? ""

describe("RendererDiagnosticsSection", () => {
  it("tells unmeasured phases apart from zero and says when stalls are not watched", () => {
    const text = rows(unmeasured).join("\n")
    expect(text).toContain("— render p95 · — resize p95")
    for (const label of [
      "Input to frame",
      "Input queue",
      "Key handlers",
      "Markdown",
      "Disk reads",
      "Terminal write",
      "Terminal drain",
      "Frame size",
    ]) {
      expect(text).toMatch(new RegExp(`${label}\\s+—`))
    }
    expect(text).toMatch(/Long tasks\s+not monitored/)
    expect(text).toContain("graphics=none · links=no · tty=yes")
  })

  it("reports every phase's percentiles, the queue and attributed long tasks", () => {
    const lines = rows(measured)
    const text = lines.join("\n")
    expect(text).toContain("3/12 visible · 50.0% cache hits")
    expect(text).toContain("4.3ms render p95 · 31.0ms resize p95")
    expect(text).toMatch(/Unknown\/rejected parts\s+2/)
    expect(text).toMatch(/Input to frame\s+p50 12\.3ms · p95 40\.0ms · max 88\.8ms \(n=42\)/)
    expect(text).toMatch(/Input queue\s+depth p95 2 · max 5 · 1 not echoed within 2s/)
    expect(text).toMatch(/Key handlers\s+p50 0\.2ms · p95 1\.5ms · max 3\.0ms \(n=42\)/)
    expect(text).toMatch(/Markdown\s+p50 1\.0ms · p95 9\.5ms · max 15\.0ms \(n=7\)/)
    expect(text).toMatch(/Disk reads\s+p50 3\.0ms · p95 6\.0ms · max 6\.0ms \(n=2\)/)
    expect(text).toMatch(/Terminal write\s+p50 0\.1ms · p95 0\.4ms · max 2\.5ms \(n=210\)/)
    expect(text).toMatch(/Frame size\s+p95 6\.0 KB · max 20\.0 KB · 1\.0 MB total/)
    expect(text).toMatch(/Long tasks\s+3 over 50\.0ms · max 310\.0ms · markdown 2 · other 1/)
  })

  it("says no stall crossed the threshold once the sampler runs", () => {
    const text = rows({ ...unmeasured, longTasks: { ...unmeasured.longTasks, monitored: true } })
    expect(text.join("\n")).toMatch(/Long tasks\s+none over 50\.0ms/)
  })

  it("localizes labels and keeps wide-glyph labels aligned to the same column", () => {
    const lines = rows(measured, "zh-CN")
    const text = lines.join("\n")
    expect(text).toContain("输入与输出耗时")
    expect(text).toContain("终端渲染器")
    expect(text).toContain("图形=无 · 链接=否 · tty=是")
    expect(text).toContain("最大 310.0ms · Markdown 分词 2 · 其他 1")
    // Every timing value starts in the same display column, CJK label or not.
    const valueColumn = (label: string) => {
      const line = row(lines, label)
      const value = line.slice(label.length).trimStart()
      const padding = line.length - label.length - value.length
      return label.length * 2 + padding
    }
    expect(valueColumn("输入到出帧")).toBe(16)
    expect(valueColumn("终端写入")).toBe(16)
    expect(valueColumn("长任务")).toBe(16)
  })
})
