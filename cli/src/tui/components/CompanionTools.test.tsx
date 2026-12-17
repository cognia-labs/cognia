import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk, __suspendTerminal } from "ink"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import { CompanionTools } from "./CompanionTools"
import {
  companionCatalog,
  inspectCompanions,
  runCompanionInstall,
  type CompanionRow,
} from "../runtime/companion-tools"
import { preparePreview, openPreview, previewSetupReady } from "../runtime/preview-controller"
import { enableInstalledSkill } from "../../skill/installed-skill"

jest.mock("../runtime/companion-tools", () => ({
  ...jest.requireActual("../runtime/companion-tools"),
  inspectCompanions: jest.fn(),
  runCompanionInstall: jest.fn(),
}))
jest.mock("../runtime/preview-controller", () => ({
  ...jest.requireActual("../runtime/preview-controller"),
  preparePreview: jest.fn(),
  openPreview: jest.fn(),
  previewSetupReady: jest.fn(),
}))
jest.mock("../../skill/installed-skill", () => ({
  enableInstalledSkill: jest.fn(),
  importInstalledSkill: jest.fn(),
}))

const rows: CompanionRow[] = companionCatalog("darwin").map((t) => ({
  ...t,
  available: false,
  version: null,
}))
const props = {
  config: { ...DEFAULT_RESOLVED_CONFIG, cwd: "/test" },
  home: "/home",
  onClose: jest.fn(),
  onSkillsChanged: jest.fn(),
  onPreview: jest.fn(),
}
const key = (input: string, k: Record<string, boolean> = {}) => act(() => __fireInput(input, k))
const enter = () => key("", { return: true })
const mounted = (extra: Partial<React.ComponentProps<typeof CompanionTools>> = {}) =>
  render(<CompanionTools {...props} {...extra} />)
const previewRow: CompanionRow = {
  ...rows[0],
  available: true,
  version: "0.19.0",
  compatibility: { level: "split", reason: "kitty", split: true },
  conflicts: ["/home/.agents/skills/terminal-browser"],
}
beforeEach(() => {
  __resetInk()
  jest.clearAllMocks()
  props.onPreview.mockReturnValue(true)
  jest.mocked(inspectCompanions).mockResolvedValue(rows)
  jest.mocked(runCompanionInstall).mockResolvedValue({ ok: true, exitCode: 0, signal: null })
  jest
    .mocked(preparePreview)
    .mockResolvedValue({ cwd: "/test", target: "/test/site.html", url: "file:///test/site.html" })
  jest.mocked(openPreview).mockResolvedValue({ cwd: "/test", target: "/test/site.html" })
})

it("filters, discloses exact user-managed install, permits refusal, and checks PATH again", async () => {
  const screen = mounted()
  await waitFor(() => expect(screen.container.textContent).toContain("agent-browser"))
  key("g")
  key("h")
  enter()
  enter()
  expect(screen.container.textContent).toContain("brew install gh")
  expect(screen.container.textContent).toContain("user-managed")
  key("n")
  expect(runCompanionInstall).not.toHaveBeenCalled()
  enter()
  key("y")
  await waitFor(() => expect(inspectCompanions).toHaveBeenCalledTimes(2))
  expect(screen.container.textContent).toContain("still unavailable")
  expect(runCompanionInstall).toHaveBeenCalledWith(
    "gh",
    expect.objectContaining({ command: "brew" }),
    expect.anything()
  )
})

it("handles Ctrl+C during a streamed installation", async () => {
  jest.mocked(runCompanionInstall).mockImplementation(async (_name, _method, options) => {
    options?.onLine?.("Installing dependencies")
    await new Promise<void>((resolve) =>
      options?.signal?.addEventListener("abort", () => resolve())
    )
    return { ok: false, exitCode: null, signal: "SIGTERM" }
  })
  const screen = mounted({ initialTool: "agent-browser" })
  await waitFor(() => expect(screen.container.textContent).toContain("npm install"))
  enter()
  key("y")
  await waitFor(() => expect(screen.container.textContent).toContain("Installing dependencies"))
  key("c", { ctrl: true })
  await waitFor(() => expect(screen.container.textContent).toContain("Cancelled"))
})

it("warns before setup, surrenders the TTY, and never enables automatically", async () => {
  jest.mocked(inspectCompanions).mockResolvedValue([previewRow])
  const screen = mounted({ initialTool: "terminal-browser" })
  await waitFor(() => expect(screen.container.textContent).toContain("terminal-browser setup"))
  enter()
  expect(screen.container.textContent).toContain("/home/.agents/skills/terminal-browser")
  expect(screen.container.textContent).toContain("AppArmor")
  key("y")
  await waitFor(() => expect(__suspendTerminal).toHaveBeenCalledTimes(1))
  expect(enableInstalledSkill).not.toHaveBeenCalled()
})

it("binds enabled skills to their discovered database ID", async () => {
  const skill = {
    status: "ready" as const,
    enabled: false,
    id: "opaque",
    dir: "/skills/terminal-browser",
  }
  jest.mocked(inspectCompanions).mockResolvedValue([
    {
      ...previewRow,
      configure: undefined,
      methods: [],
      skill: "inactive",
      skillDir: skill.dir,
      skillInfo: skill,
    },
  ])
  jest.mocked(enableInstalledSkill).mockResolvedValue({ ...skill, enabled: true })
  const screen = mounted({ initialTool: "terminal-browser" })
  await waitFor(() => expect(screen.container.textContent).toContain("Enable Skill"))
  enter()
  expect(enableInstalledSkill).not.toHaveBeenCalled()
  key("y")
  await waitFor(() => expect(props.onSkillsChanged).toHaveBeenCalledWith("opaque", true))
})

it("keeps the requested preview selected when Enter arrives before detection finishes", async () => {
  jest.mocked(inspectCompanions).mockResolvedValue([previewRow])
  const screen = mounted({ previewTarget: "site.html" })
  enter()
  await waitFor(() => expect(screen.container.textContent).toContain("Preview in a new right pane"))
  expect(openPreview).not.toHaveBeenCalled()
})

it("only opens a target after explicit consent, with setup effects and manual-only status", async () => {
  jest.mocked(inspectCompanions).mockResolvedValue([previewRow])
  const screen = mounted({ previewTarget: "site.html" })
  await waitFor(() => expect(screen.container.textContent).toContain("Preview in a new right pane"))
  enter()
  expect(screen.container.textContent).toContain("first launch")
  expect(screen.container.textContent).toContain("/test/site.html")
  expect(screen.container.textContent).toContain("--split right --size 0.55")
  expect(screen.container.textContent).not.toContain("Each action")
  expect(openPreview).not.toHaveBeenCalled()
  key("y")
  await waitFor(() =>
    expect(props.onPreview).toHaveBeenCalledWith(
      { target: "/test/site.html", cwd: "/test" },
      expect.anything()
    )
  )
  expect(openPreview).toHaveBeenCalledWith(expect.anything(), expect.anything(), { bind: false })
  expect(screen.container.textContent).toContain("Manual preview only")
})

it("requires a new review if setup state changes after review, before even listing tabs", async () => {
  jest
    .mocked(inspectCompanions)
    .mockResolvedValueOnce([{ ...previewRow, setupReady: true }])
    .mockResolvedValue([previewRow])
  const screen = mounted({ previewTarget: "site.html", agentPreview: true })
  await waitFor(() => expect(screen.container.textContent).toContain("Preview in a new right pane"))
  enter()
  expect(screen.container.textContent).toContain("Each action")
  key("y")
  await waitFor(() => expect(screen.container.textContent).toContain("unverified"))
  expect(openPreview).not.toHaveBeenCalled()
  enter()
  expect(screen.container.textContent).toContain("first launch")
  key("n")
  expect(openPreview).not.toHaveBeenCalled()
})

it.each([
  ["0.19.0", true, true],
  ["0.19.0", false, false],
  ["0.19.0-rc.1", true, false],
  ["0.13.4", true, false],
  [null, true, false],
] as const)(
  "checks version %s and setup %s before handing the target to the agent",
  async (version, ready, enabled) => {
    jest
      .mocked(inspectCompanions)
      .mockResolvedValue([{ ...previewRow, version, setupReady: ready }])
    jest.mocked(previewSetupReady).mockResolvedValue(ready)
    const preview = { cwd: "/test", target: "/test/site.html" }
    const binding = {
      browser: "new",
      targetId: "abcd",
      active: true,
      tab: 1,
      url: "file:///test/site.html",
    }
    jest.mocked(openPreview).mockResolvedValue({ ...preview, binding })
    const screen = mounted({ previewTarget: "site.html", agentPreview: true })
    await waitFor(() =>
      expect(screen.container.textContent).toContain("Preview in a new right pane")
    )
    enter()
    expect(screen.container.textContent).toContain(enabled ? "Each action" : "Manual preview only")
    key("y")
    await waitFor(() => expect(props.onPreview).toHaveBeenCalled())
    expect(openPreview).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      bind: enabled,
    })
    expect(props.onPreview).toHaveBeenCalledWith(
      enabled ? { ...preview, binding } : preview,
      expect.anything()
    )
  }
)

it("shows manual mode when the host cannot register a verified preview", async () => {
  jest.mocked(inspectCompanions).mockResolvedValue([{ ...previewRow, setupReady: true }])
  jest.mocked(previewSetupReady).mockResolvedValue(true)
  jest.mocked(openPreview).mockResolvedValue({
    cwd: "/test",
    target: "/test/site.html",
    binding: {
      browser: "new",
      targetId: "page",
      active: true,
      tab: 1,
      url: "file:///test/site.html",
    },
  })
  props.onPreview.mockReturnValue(false)
  const screen = mounted({ previewTarget: "site.html", agentPreview: true })
  await waitFor(() => expect(screen.container.textContent).toContain("Preview in a new right pane"))
  enter()
  key("y")
  await waitFor(() => expect(props.onPreview).toHaveBeenCalled())
  expect(screen.container.textContent).toContain("Manual preview only")
})

it("never replaces an unsupported current pane", async () => {
  jest
    .mocked(inspectCompanions)
    .mockResolvedValue([
      { ...previewRow, compatibility: { level: "display", reason: "vscode", split: false } },
    ])
  const screen = mounted({ previewTarget: "site.html" })
  await waitFor(() =>
    expect(screen.container.textContent).toContain("Automatic splitting is unavailable")
  )
  expect(screen.container.textContent).not.toContain("Preview in a new right pane")
  expect(openPreview).not.toHaveBeenCalled()
})

it("filters to missing plugin requirements and offers a separate review for outdated binaries", async () => {
  jest
    .mocked(inspectCompanions)
    .mockResolvedValue([...rows.slice(0, 2), { ...rows[2], available: true, version: "2.0.0" }])
  const screen = mounted({ requiredTools: [{ name: "gh", minVersion: "3.0.0" }] })
  await waitFor(() => expect(screen.container.textContent).toContain("3.0.0"))
  expect(screen.container.textContent).not.toContain("terminal-browser")
  enter()
  expect(screen.container.textContent).toContain("brew install gh")
  expect(runCompanionInstall).not.toHaveBeenCalled()
})
