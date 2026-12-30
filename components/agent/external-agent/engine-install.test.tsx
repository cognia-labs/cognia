/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import externalAgentEn from "@/i18n/messages/en/externalAgent.json"
import programsEn from "@/i18n/messages/en/plugins/programs.json"

const mockLocal = jest.fn(() => true)
jest.mock("@/lib/ai/agent/external/agent-transport", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/agent-transport"),
  runsExternalAgentProcessesLocally: () => mockLocal(),
}))
const mockRun = jest.fn()
jest.mock("@/hooks/plugins/run-program-install", () => ({
  canRunProgramInstall: () => mockLocal(),
  runProgramInstall: (...args: unknown[]) => mockRun(...args),
}))
/** The tools of this computer. */
const mockTools = new Set<string>()
const mockForget = jest.fn(async (_name: string) => undefined)
jest.mock("@/lib/cli-bridge/detect-cli", () => ({
  detectCli: async (name: string) => ({ available: mockTools.has(name), version: null }),
  forgetDetectedCli: (name: string) => mockForget(name),
}))
const mockInspect = jest.fn()
jest.mock("@/lib/ai/agent/external/lifecycle/service", () => ({
  getExternalAgentLifecycleService: async () => ({
    inspectRuntime: async (runtimeId: string) => ({
      assessment: { verdict: await mockInspect(runtimeId) },
    }),
  }),
}))
const mockForgetRuntimes = jest.fn()
jest.mock("@/lib/ai/agent/external/config/installed-runtimes", () => ({
  forgetInstalledRuntimes: () => mockForgetRuntimes(),
}))
const mockOs = jest.fn(() => "macos")
jest.mock("@/lib/platform/os", () => ({
  ...jest.requireActual("@/lib/platform/os"),
  detectDesktopOsFamily: () => mockOs(),
}))
jest.mock("@/components/terminal/terminal-instance", () => ({
  TerminalInstance: ({ sessionId }: { sessionId: string }) => (
    <textarea aria-label={`terminal ${sessionId}`} />
  ),
}))
jest.mock("@/components/ui/sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}))

import { CHECK_INTERVAL_MS } from "@/hooks/plugins/use-program-install"
import { toast } from "@/components/ui/sonner"

import { EngineInstall, type EngineInstallProps } from "./engine-install"

const t = externalAgentEn.install
const CODEX = "OpenAI Codex (app-server)"

function view(props: Partial<EngineInstallProps>) {
  return (
    <NextIntlClientProvider
      locale="en"
      messages={{ externalAgent: externalAgentEn, plugins: { programs: programsEn } }}
    >
      <EngineInstall runtimeId="codex-app-server" missing recheck={jest.fn()} {...props} />
    </NextIntlClientProvider>
  )
}
async function show(props: Partial<EngineInstallProps> = {}) {
  const result = render(view(props))
  await act(async () => {})
  return result
}
const installButton = (engine = CODEX) =>
  screen.queryByRole("button", { name: `Install ${engine} in a terminal` })

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  mockLocal.mockReturnValue(true)
  mockOs.mockReturnValue("macos")
  mockTools.clear()
  mockTools.add("npm")
  mockInspect.mockResolvedValue("missing")
  mockRun.mockResolvedValue({ sessionId: "session-1", ended: Promise.resolve(false) })
})
afterEach(() => jest.useRealTimers())

describe("on the computer that runs the agents", () => {
  it("shows the command in full and runs it only on the click", async () => {
    await show()
    expect(screen.getByText("npm install -g @openai/codex")).toBeVisible()
    expect(mockRun).not.toHaveBeenCalled()

    await act(async () => fireEvent.click(installButton()!))
    expect(mockRun).toHaveBeenCalledWith(CODEX, "npm install -g @openai/codex", expect.any(Number))
    expect(await screen.findByLabelText("terminal session-1")).toBeInTheDocument()
  })

  it("looks for the engine while the command runs, and keeps the terminal once it is there", async () => {
    const recheck = jest.fn()
    const { rerender } = await show({ recheck })
    await act(async () => fireEvent.click(installButton()!))

    await act(() => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS))
    expect(mockInspect).toHaveBeenCalledWith("codex-app-server")
    expect(recheck).not.toHaveBeenCalled()
    // Nothing could be asked: that is not the engine being there.
    mockInspect.mockResolvedValue("not-checked")
    await act(() => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS))
    expect(recheck).not.toHaveBeenCalled()

    mockInspect.mockResolvedValue("supported-uncertified")
    await act(() => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS))
    expect(mockForgetRuntimes).toHaveBeenCalledTimes(1)
    // The view that says "missing" is still asking, and must not be asked again.
    await act(() => jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3))
    expect(recheck).toHaveBeenCalledTimes(1)
    expect(installButton()).toBeNull()

    rerender(view({ recheck, missing: false }))
    expect(screen.getByLabelText("terminal session-1")).toBeInTheDocument()
    // Removed again later, it is offered again.
    rerender(view({ recheck, missing: true }))
    await act(async () => {})
    expect(installButton()).toBeInTheDocument()
  })

  it("uses the next way when the tool of the first is not here", async () => {
    mockTools.clear()
    mockTools.add("brew")
    await show()
    expect(screen.getByText("brew install codex")).toBeVisible()
  })

  it("names the tools when none is here, and sees one that was just installed", async () => {
    mockTools.clear()
    await show()
    expect(screen.getByText(/does not have \(npm, brew\)/)).toBeVisible()
    expect(installButton()).toBeNull()
    expect(screen.getByLabelText("npm install command")).toHaveValue("npm install -g @openai/codex")

    mockTools.add("npm")
    await act(async () => fireEvent.click(screen.getByRole("button", { name: t.checkAgain })))
    expect(mockForget.mock.calls.map(([name]) => name)).toEqual(["npm", "brew"])
    expect(installButton()).toBeInTheDocument()
  })

  it("says where a vendor's script comes from", async () => {
    mockTools.add("curl").add("bash").add("sh")
    await show({ runtimeId: "cursor-agent" })
    expect(screen.getByText("curl -fsSL https://cursor.com/install | bash")).toBeVisible()
    expect(screen.getByText("This downloads a script from cursor.com and runs it.")).toBeVisible()
  })

  it("offers nothing for an engine that does not run on this system", async () => {
    mockOs.mockReturnValue("windows")
    const { container } = await show({ runtimeId: "opencode-acp" })
    expect(container).toBeEmptyDOMElement()
  })

  it("links to the vendor's guide when there is no command", async () => {
    await show({ runtimeId: "kiro-cli" })
    expect(screen.getByText(t.noCommand)).toBeVisible()
    expect(screen.getByRole("link", { name: t.guide })).toHaveAttribute(
      "href",
      "https://kiro.dev/docs/cli/installation/"
    )
  })

  it.each([
    ["an engine that is there", { missing: false }],
    ["an engine with an installer of its own", { runtimeId: "deepseek-harness" }],
    ["a server", { runtimeId: "opencode-remote" }],
    ["an engine the catalog does not have", { runtimeId: "unknown" }],
  ])("shows nothing for %s", async (_name, props) => {
    const { container } = await show(props)
    expect(container).toBeEmptyDOMElement()
  })
})

describe("on a phone or a paired browser", () => {
  beforeEach(() => mockLocal.mockReturnValue(false))

  it("lists every command to copy, and runs none", async () => {
    const recheck = jest.fn()
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    await show({ recheck })

    expect(screen.getByText(/Run one of these on the computer/)).toBeVisible()
    expect(screen.getByLabelText("npm install command")).toHaveValue("npm install -g @openai/codex")
    expect(screen.getByLabelText("Homebrew install command")).toHaveValue("brew install codex")
    expect(installButton()).toBeNull()

    const copy = screen.getByRole("button", { name: "Copy the Homebrew install command" })
    await act(async () => fireEvent.click(copy))
    expect(writeText).toHaveBeenCalledWith("brew install codex")
    expect(toast.success).toHaveBeenCalledWith(t.copied)

    fireEvent.click(screen.getByRole("button", { name: t.checkAgain }))
    expect(recheck).toHaveBeenCalledTimes(1)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("shows nothing while the engine is there", async () => {
    const { container } = await show({ missing: false })
    expect(container).toBeEmptyDOMElement()
  })
})
