import React from "react"
import { render } from "@testing-library/react"
import { __resetInk } from "ink"

import { CliI18nProvider } from "../../i18n"
import type { CogniaParityReport } from "../../state/types"
import { CogniaParitySection, KeyValueRow, TopToolsBarList } from "./StatsSections"

const baseParity: CogniaParityReport = {
  backend: "codex",
  contextVersion: "v124",
  attachable: true,
  running: true,
  builtinToolCount: 12,
  hostToolCount: 3,
  userMcpCount: 1,
  connections: 2,
  restartRequired: ["cwd", "mcp"],
}

describe("TopToolsBarList", () => {
  beforeEach(() => __resetInk())

  it("returns null when items is empty", () => {
    const { container } = render(<TopToolsBarList items={[]} />)
    expect(container.textContent).toBe("")
  })

  it("renders column mode with custom labels, colors, and progress bars", () => {
    const { container } = render(
      <TopToolsBarList
        items={[
          { name: "read", count: 10, label: "read ×10" },
          { name: "bash", count: 5, label: "bash ×5 (1✗)", labelColor: "yellow" },
        ]}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Top tools")
    expect(text).toContain("read ×10")
    expect(text).toContain("bash ×5 (1✗)")
    expect(text).toContain("▰")
  })

  it("renders column mode with indent and default name/count formatting", () => {
    const { container } = render(
      <TopToolsBarList indent="  " items={[{ name: "Bash", count: 4 }]} />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Top tools")
    expect(text).toContain("Bash 4")
  })

  it("renders inline mode on a single line with formatted countLabel", () => {
    const { container } = render(
      <TopToolsBarList
        mode="inline"
        items={[
          { name: "Bash", count: 1200, countLabel: "1.2k" },
          { name: "Edit", count: 600, countLabel: "600" },
        ]}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("Top tools  ")
    expect(text).toContain("Bash 1.2k")
    expect(text).toContain("Edit 600")
  })
})

describe("KeyValueRow", () => {
  beforeEach(() => __resetInk())

  it("pads the muted label to labelWidth and renders value or children", () => {
    const { container: viaProp } = render(
      <KeyValueRow label="Provider" value="anthropic" labelWidth={13} />
    )
    expect(viaProp.textContent).toBe("Provider     anthropic")

    const { container: viaChildren } = render(
      <KeyValueRow label="Turns" labelWidth={16} valueColor="green">
        4
      </KeyValueRow>
    )
    expect(viaChildren.textContent).toBe("Turns           4")
  })

  it("pads a CJK label by display width so values line up (A17)", () => {
    const { container: wide } = render(<KeyValueRow label="工作目录" value="/w" labelWidth={13} />)
    const { container: narrow } = render(<KeyValueRow label="Logs" value="/w" labelWidth={13} />)
    // 4 two-column characters + 5 spaces = 13 columns, the same as "Logs" + 9.
    expect(wide.textContent).toBe("工作目录     /w")
    expect(narrow.textContent).toBe("Logs         /w")
  })
})

describe("CogniaParitySection", () => {
  beforeEach(() => __resetInk())

  it("renders compact status rows and built-in readiness lines", () => {
    const { container } = render(
      <CogniaParitySection
        parity={{
          ...baseParity,
          builtin: {
            phase: "ready",
            runtime: "ai-sdk",
            capabilities: [],
            skills: false,
            categories: { sandbox: { state: "failed", reason: "Reinstall" } },
          },
        }}
        variant="compact"
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("12 built-in · 3 host · 1 user MCP")
    expect(text).toContain("Context ver")
    expect(text).toContain("v124")
    expect(text).toContain("Runtime: ai-sdk · ready")
    expect(text).toContain("sandbox: failed — Reinstall")
  })

  it("distinguishes attachable vs unavailable bridges in both variants", () => {
    const notStarted: CogniaParityReport = { ...baseParity, running: false, attachable: true }
    const unsupported: CogniaParityReport = { ...baseParity, running: false, attachable: false }

    expect(
      render(<CogniaParitySection parity={notStarted} variant="compact" />).container.textContent
    ).toContain("bridge not started")
    expect(
      render(<CogniaParitySection parity={unsupported} variant="compact" />).container.textContent
    ).toContain("unavailable on this agent")

    const detailedRunning = render(<CogniaParitySection parity={baseParity} variant="detailed" />)
      .container.textContent
    expect(detailedRunning).toContain("Cognia parity")
    expect(detailedRunning).toContain("running · 2 connected")
    expect(detailedRunning).toContain("12 built-in · 3 host")
    expect(detailedRunning).toContain("User MCP")
    expect(detailedRunning).toContain("cwd, mcp")

    expect(
      render(<CogniaParitySection parity={notStarted} variant="detailed" />).container.textContent
    ).toContain("not started")
    expect(
      render(<CogniaParitySection parity={unsupported} variant="detailed" />).container.textContent
    ).toContain("unsupported by this agent")
  })

  it("localizes TopToolsBarList and CogniaParitySection in zh-CN", () => {
    const toolsText =
      render(
        <CliI18nProvider locale="zh-CN">
          <TopToolsBarList items={[{ name: "Bash", count: 4 }]} />
        </CliI18nProvider>
      ).container.textContent ?? ""
    expect(toolsText).toContain("常用工具")

    const detailedText =
      render(
        <CliI18nProvider locale="zh-CN">
          <CogniaParitySection parity={baseParity} variant="detailed" />
        </CliI18nProvider>
      ).container.textContent ?? ""
    expect(detailedText).toContain("Cognia 能力对齐")
    expect(detailedText).toContain("工具桥接")
    expect(detailedText).toContain("运行中 · 已连接 2 个")
    expect(detailedText).toContain("12 内置 · 3 宿主")
    expect(detailedText).toContain("重启条件")

    const compactText =
      render(
        <CliI18nProvider locale="zh-CN">
          <CogniaParitySection parity={baseParity} variant="compact" />
        </CliI18nProvider>
      ).container.textContent ?? ""
    expect(compactText).toContain("Cognia 工具")
    expect(compactText).toContain("12 内置 · 3 宿主 · 1 用户 MCP")
    expect(compactText).toContain("上下文版本")
  })
})
