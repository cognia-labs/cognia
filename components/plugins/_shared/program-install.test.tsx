/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))
jest.mock("@/components/terminal/terminal-instance", () => ({
  TerminalInstance: ({ sessionId }: { sessionId: string }) => (
    <textarea aria-label={`terminal ${sessionId}`} />
  ),
}))

const mockOs = jest.fn(() => "macos")
jest.mock("@/lib/platform/os", () => ({
  ...jest.requireActual("@/lib/platform/os"),
  detectDesktopOsFamily: () => mockOs(),
}))

import type { UseProgramInstall } from "@/hooks/plugins/use-program-install"
import {
  keepEscapeInTerminal,
  ProgramCondition,
  ProgramInstallAction,
  ProgramInstallTerminal,
} from "./program-install"

const setup = (over: Partial<UseProgramInstall> = {}): UseProgramInstall => ({
  commands: { jq: { command: "brew install jq" } },
  run: null,
  waiting: false,
  notFound: false,
  failed: false,
  install: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn(),
  checkNow: jest.fn().mockResolvedValue(undefined),
  ...over,
})
const run = { program: "jq", command: "brew install jq", sessionId: "session-1" }

describe("ProgramCondition", () => {
  it("names the feature in the language of the app", () => {
    render(
      <ProgramCondition
        program={{ name: "ffmpeg", features: ["video"] }}
        manifest={{
          requires: { features: [{ id: "video", label: "Video", labelKey: "video" }] },
          i18n: { locales: { "zh-CN": { video: "录像" } } } as never,
        }}
      />
    )
    expect(screen.getByText('onlyFor:{"features":"录像"}')).toBeVisible()
  })

  it("says nothing about a program that is simply required", () => {
    const { container } = render(
      <ProgramCondition
        program={{ name: "git", anyOf: "vcs" }}
        manifest={{ requires: { binaries: [{ name: "git", anyOf: "vcs" }] } }}
      />
    )
    expect(container).toBeEmptyDOMElement()
  })
})

describe("ProgramInstallAction", () => {
  it("shows the whole command next to the button that runs it", () => {
    const state = setup()
    render(<ProgramInstallAction program="jq" setup={state} />)
    expect(screen.getByText("brew install jq")).toBeVisible()
    // It also sits in forms, which it must not submit.
    expect(screen.getByRole("button")).toHaveAttribute("type", "button")
    fireEvent.click(screen.getByRole("button"))
    expect(state.install).toHaveBeenCalledWith("jq")
  })

  it("offers nothing without a command, and holds back a second install", () => {
    const { container, rerender } = render(<ProgramInstallAction program="adb" setup={setup()} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ProgramInstallAction program="jq" setup={setup({ run, waiting: true })} />)
    expect(screen.getByRole("button")).toBeDisabled()
  })
})

describe("ProgramInstallTerminal", () => {
  it("keeps the terminal in view after the wait is over", async () => {
    const { rerender } = render(
      <ProgramInstallTerminal setup={setup({ run, waiting: true })} />
    )
    expect(screen.getByRole("status")).toHaveTextContent('waiting:{"program":"jq"}')
    expect(await screen.findByLabelText("terminal session-1")).toBeInTheDocument()
    rerender(<ProgramInstallTerminal setup={setup({ run })} />)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByLabelText("terminal session-1")).toBeInTheDocument()
  })

  it("lets the user stop waiting, and says when the command brought nothing", () => {
    const state = setup({ run, waiting: true })
    const { rerender } = render(<ProgramInstallTerminal setup={state} />)
    fireEvent.click(screen.getByRole("button", { name: "stopWaiting" }))
    expect(state.stop).toHaveBeenCalled()

    rerender(<ProgramInstallTerminal setup={setup({ run, notFound: true })} />)
    expect(screen.getByRole("alert")).toHaveTextContent('notFound:{"program":"jq"}')
    // A running Windows app does not see a search path that an installer changed.
    mockOs.mockReturnValue("windows")
    rerender(<ProgramInstallTerminal setup={setup({ run, notFound: true })} />)
    expect(screen.getByRole("alert")).toHaveTextContent('notFoundRestart:{"program":"jq"}')
  })

  it("leaves Escape to the terminal, and to nothing else", async () => {
    render(
      <>
        <ProgramInstallTerminal setup={setup({ run })} />
        <input aria-label="outside" />
      </>
    )
    const escape = (target: Element) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
      Object.defineProperty(event, "target", { value: target })
      keepEscapeInTerminal(event)
      return event.defaultPrevented
    }
    expect(escape(await screen.findByLabelText("terminal session-1"))).toBe(true)
    expect(escape(screen.getByLabelText("outside"))).toBe(false)
  })
})
