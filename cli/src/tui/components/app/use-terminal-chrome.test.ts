/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useTerminalChrome, type TerminalChromeOptions } from "./use-terminal-chrome"
import * as screenMod from "../../screen"
import * as titleMod from "../../terminal-title"
import * as notifyMod from "../../notify"
import * as notifyDesktopMod from "../../notify-desktop"
import type { ScreenStream } from "../../screen"
import type { TitleStream } from "../../terminal-title"

jest.mock("../../screen", () => ({
  enterAltScreen: jest.fn(),
  exitAltScreen: jest.fn(),
  applyMouseMode: jest.fn(),
  resetMouse: jest.fn(),
}))
jest.mock("../../terminal-title", () => ({
  applyTerminalTitle: jest.fn(),
  resetTerminalTitle: jest.fn(),
  computeTitle: jest.fn(() => "TITLE"),
}))
jest.mock("../../notify", () => ({
  emitCompletionBell: jest.fn(),
  shouldNotifyOnDone: jest.fn(() => true),
}))
jest.mock("../../notify-desktop", () => ({
  emitDesktopNotification: jest.fn(),
}))

const screen = { write: jest.fn() } as unknown as ScreenStream
const titleSink = { write: jest.fn() } as unknown as TitleStream

function baseOpts(over: Partial<TerminalChromeOptions> = {}): TerminalChromeOptions {
  return {
    fullscreen: true,
    screen,
    mouseMode: "scroll",
    altScreenPreEntered: false,
    stdout: undefined,
    clearScreen: jest.fn(),
    dispatch: jest.fn(),
    titleEnabled: true,
    titleSink,
    titleEnv: undefined,
    busy: false,
    awaitingInput: false,
    activityKind: undefined,
    cwd: "/repo/project",
    notifyEnabled: false,
    desktopNotifyEnabled: false,
    lastCompletion: undefined,
    now: () => 0,
    locale: undefined,
    ...over,
  }
}

describe("useTerminalChrome — alt screen", () => {
  afterEach(() => jest.clearAllMocks())

  it("keeps terminal modes under a single owner when a second session mounts", () => {
    const { unmount } = renderHook(() => useTerminalChrome(baseOpts({ ownsScreen: false })))
    unmount()
    expect(screenMod.enterAltScreen).not.toHaveBeenCalled()
    expect(screenMod.exitAltScreen).not.toHaveBeenCalled()
    expect(screenMod.resetMouse).not.toHaveBeenCalled()
  })

  it("enters the alt screen + applies the mouse mode on mount, restores on unmount", () => {
    const { unmount } = renderHook(() => useTerminalChrome(baseOpts()))
    expect(screenMod.enterAltScreen).toHaveBeenCalledWith(screen)
    expect(screenMod.applyMouseMode).toHaveBeenCalledWith("scroll", screen, { drag: undefined })
    unmount()
    expect(screenMod.resetMouse).toHaveBeenCalledWith(screen)
    expect(screenMod.exitAltScreen).toHaveBeenCalledWith(screen)
  })

  it("seeds button-event tracking when in-app selection is on", () => {
    renderHook(() => useTerminalChrome(baseOpts({ mouseDrag: true })))
    expect(screenMod.applyMouseMode).toHaveBeenCalledWith("scroll", screen, { drag: true })
  })

  it("skips the enter when mount.tsx pre-entered the alt screen", () => {
    renderHook(() => useTerminalChrome(baseOpts({ altScreenPreEntered: true })))
    expect(screenMod.enterAltScreen).not.toHaveBeenCalled()
  })

  it("enters and leaves alternate buffers when the layout changes", () => {
    const { rerender, unmount } = renderHook(
      ({ fullscreen }) => useTerminalChrome(baseOpts({ fullscreen })),
      { initialProps: { fullscreen: false } }
    )
    expect(screenMod.enterAltScreen).not.toHaveBeenCalled()
    rerender({ fullscreen: true })
    expect(screenMod.enterAltScreen).toHaveBeenCalledTimes(1)
    rerender({ fullscreen: false })
    expect(screenMod.exitAltScreen).toHaveBeenCalledTimes(1)
    unmount()
    expect(screenMod.exitAltScreen).toHaveBeenCalledTimes(1)
  })
  it("does nothing in scrollback (non-fullscreen) mode", () => {
    renderHook(() => useTerminalChrome(baseOpts({ fullscreen: false })))
    expect(screenMod.enterAltScreen).not.toHaveBeenCalled()
  })
})

describe("useTerminalChrome — title", () => {
  afterEach(() => jest.clearAllMocks())

  it("applies the computed title and restores the default on unmount", () => {
    const { unmount } = renderHook(() => useTerminalChrome(baseOpts()))
    expect(titleMod.applyTerminalTitle).toHaveBeenCalledWith("TITLE", titleSink, undefined)
    unmount()
    expect(titleMod.resetTerminalTitle).toHaveBeenCalledWith(titleSink, undefined)
  })

  it("never writes the title when disabled", () => {
    const { unmount } = renderHook(() => useTerminalChrome(baseOpts({ titleEnabled: false })))
    expect(titleMod.applyTerminalTitle).not.toHaveBeenCalled()
    unmount()
    expect(titleMod.resetTerminalTitle).not.toHaveBeenCalled()
  })

  it("passes the project basename, busy + activity to computeTitle", () => {
    renderHook(() =>
      useTerminalChrome(baseOpts({ busy: true, activityKind: "goal", cwd: "/a/b/myproj" }))
    )
    expect(titleMod.computeTitle).toHaveBeenCalledWith({
      busy: true,
      awaitingInput: false,
      activity: "goal",
      dir: "myproj",
    })
  })
})

describe("useTerminalChrome — completion notification", () => {
  afterEach(() => jest.clearAllMocks())

  const doneTurn = { kind: "turn" as const, status: "done" as const, label: "Response ready" }

  it("rings the bell on a done turn when the elapsed gate passes", () => {
    const now = jest.fn().mockReturnValueOnce(1000).mockReturnValueOnce(6000)
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true, now }),
    })
    rerender(baseOpts({ busy: false, notifyEnabled: true, lastCompletion: doneTurn, now }))
    expect(notifyMod.shouldNotifyOnDone).toHaveBeenCalledWith(true, 5000)
    expect(notifyMod.emitCompletionBell).toHaveBeenCalledWith(titleSink, undefined)
  })

  it("does not ring a done turn when the elapsed gate fails", () => {
    ;(notifyMod.shouldNotifyOnDone as jest.Mock).mockReturnValueOnce(false)
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true }),
    })
    rerender(baseOpts({ busy: false, notifyEnabled: true, lastCompletion: doneTurn }))
    expect(notifyMod.emitCompletionBell).not.toHaveBeenCalled()
  })

  it("always rings on an error completion regardless of duration", () => {
    const errorTurn = { kind: "turn" as const, status: "error" as const, label: "Auth failed" }
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true }),
    })
    rerender(baseOpts({ busy: false, notifyEnabled: true, lastCompletion: errorTurn }))
    // The elapsed gate is bypassed for errors.
    expect(notifyMod.shouldNotifyOnDone).not.toHaveBeenCalled()
    expect(notifyMod.emitCompletionBell).toHaveBeenCalled()
  })

  it("never notifies on an aborted completion", () => {
    const aborted = { kind: "turn" as const, status: "aborted" as const, label: "Interrupted" }
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true }),
    })
    rerender(baseOpts({ busy: false, notifyEnabled: true, lastCompletion: aborted }))
    expect(notifyMod.emitCompletionBell).not.toHaveBeenCalled()
    expect(notifyDesktopMod.emitDesktopNotification).not.toHaveBeenCalled()
  })

  it("notifies on a background-run completion (no busy edge) when notify is on", () => {
    const activityDone = { kind: "activity" as const, status: "done" as const, label: "goal done" }
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ notifyEnabled: true }),
    })
    rerender(baseOpts({ notifyEnabled: true, lastCompletion: activityDone }))
    expect(notifyMod.emitCompletionBell).toHaveBeenCalled()
  })

  it("fires a desktop notification when desktopNotifyEnabled, with an error title", () => {
    const errorTurn = { kind: "turn" as const, status: "error" as const, label: "Network error" }
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true, desktopNotifyEnabled: true }),
    })
    rerender(
      baseOpts({
        busy: false,
        notifyEnabled: true,
        desktopNotifyEnabled: true,
        lastCompletion: errorTurn,
      })
    )
    expect(notifyDesktopMod.emitDesktopNotification).toHaveBeenCalledWith(
      "cognia — error",
      "Network error",
      titleSink,
      undefined
    )
  })

  it("suppresses the desktop notification when only the bell is enabled", () => {
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ busy: true, notifyEnabled: true, desktopNotifyEnabled: false }),
    })
    rerender(
      baseOpts({
        busy: false,
        notifyEnabled: true,
        desktopNotifyEnabled: false,
        lastCompletion: doneTurn,
      })
    )
    expect(notifyMod.emitCompletionBell).toHaveBeenCalled()
    expect(notifyDesktopMod.emitDesktopNotification).not.toHaveBeenCalled()
  })
})

describe("useTerminalChrome — terminal focus gating (T26)", () => {
  afterEach(() => jest.clearAllMocks())

  const awaiting = (terminalFocused: boolean | undefined) => {
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ notifyEnabled: true, desktopNotifyEnabled: true, terminalFocused }),
    })
    rerender(
      baseOpts({
        notifyEnabled: true,
        desktopNotifyEnabled: true,
        terminalFocused,
        awaitingInput: true,
      })
    )
  }

  it.each([
    ["unknown (no focus report yet)", undefined],
    ["blurred", false],
  ])("alerts on a pending approval while focus is %s", (_label, focused) => {
    awaiting(focused)
    expect(notifyMod.emitCompletionBell).toHaveBeenCalledTimes(1)
    expect(notifyDesktopMod.emitDesktopNotification).toHaveBeenCalledWith(
      "cognia — input needed",
      "Waiting for approval or response",
      titleSink,
      undefined
    )
  })

  it("localizes the desktop notification text (G05)", () => {
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ notifyEnabled: true, desktopNotifyEnabled: true, locale: "zh-CN" }),
    })
    rerender(
      baseOpts({
        notifyEnabled: true,
        desktopNotifyEnabled: true,
        locale: "zh-CN",
        awaitingInput: true,
      })
    )
    expect(notifyDesktopMod.emitDesktopNotification).toHaveBeenCalledWith(
      "cognia — 需要你的输入",
      "正在等待批准或回复",
      titleSink,
      undefined
    )
    rerender(
      baseOpts({
        notifyEnabled: true,
        desktopNotifyEnabled: true,
        locale: "zh-CN",
        lastCompletion: { kind: "turn", status: "error", label: "boom" },
      })
    )
    expect(notifyDesktopMod.emitDesktopNotification).toHaveBeenLastCalledWith(
      "cognia — 出错",
      "boom",
      titleSink,
      undefined
    )
  })

  it("stays quiet about a pending approval only when the terminal reported focus", () => {
    awaiting(true)
    expect(notifyMod.emitCompletionBell).not.toHaveBeenCalled()
    expect(notifyDesktopMod.emitDesktopNotification).not.toHaveBeenCalled()
  })

  it("keeps the completion bell but drops the desktop popup while focused", () => {
    const done = { kind: "activity" as const, status: "done" as const, label: "goal done" }
    const opts = { notifyEnabled: true, desktopNotifyEnabled: true }
    const { rerender } = renderHook((p: TerminalChromeOptions) => useTerminalChrome(p), {
      initialProps: baseOpts({ ...opts, terminalFocused: true }),
    })
    rerender(baseOpts({ ...opts, terminalFocused: true, lastCompletion: done }))
    expect(notifyMod.emitCompletionBell).toHaveBeenCalledTimes(1)
    expect(notifyDesktopMod.emitDesktopNotification).not.toHaveBeenCalled()
    rerender(baseOpts({ ...opts, terminalFocused: false, lastCompletion: { ...done } }))
    expect(notifyDesktopMod.emitDesktopNotification).toHaveBeenCalledTimes(1)
  })
})

describe("useTerminalChrome — resize repaint", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    jest.useRealTimers()
    jest.clearAllMocks()
  })

  it("debounces a scrollback resize into a clear + REPAINT", () => {
    const handlers: Array<() => void> = []
    const stdout = {
      on: (_e: "resize", cb: () => void) => handlers.push(cb),
      off: jest.fn(),
    }
    const clearScreen = jest.fn()
    const dispatch = jest.fn()
    renderHook(() =>
      useTerminalChrome(baseOpts({ fullscreen: false, stdout, clearScreen, dispatch }))
    )
    expect(handlers).toHaveLength(1)
    act(() => {
      handlers[0]()
      jest.advanceTimersByTime(120)
    })
    expect(clearScreen).toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledWith({ type: "REPAINT" })
  })

  it("registers no resize listener in fullscreen mode", () => {
    const on = jest.fn()
    renderHook(() =>
      useTerminalChrome(baseOpts({ fullscreen: true, stdout: { on, off: jest.fn() } }))
    )
    expect(on).not.toHaveBeenCalled()
  })
})

it("honors the extension presentation title through the existing terminal title sink", () => {
  renderHook(() => useTerminalChrome(baseOpts({ extensionTitle: "Extension workspace" })))
  expect(titleMod.applyTerminalTitle).toHaveBeenLastCalledWith(
    "Extension workspace",
    titleSink,
    undefined
  )
})
