import React from "react"
import { Readable } from "node:stream"
import { act, render, screen } from "@testing-library/react"
import * as ink from "ink"
import { __fireInput, __firePaste, __resetInk } from "ink"

import {
  TuiInputProvider,
  extractFocusReports,
  installTerminalReportTap,
  useComposerInput,
  useCriticalInput,
  useGlobalInput,
  useModalBodyInput,
  useModalInput,
  useTerminalFocus,
  useTuiInput,
} from "./input-router"
import {
  resetRenderDiagnostics,
  snapshotRenderDiagnostics,
  startTerminalDiagnostics,
} from "../runtime/render-diagnostics"

function Route({
  name,
  priority,
  active = true,
  handled = true,
  calls,
}: {
  name: string
  priority: number
  active?: boolean
  handled?: boolean
  calls: string[]
}): React.ReactElement {
  useTuiInput(
    () => {
      calls.push(name)
      return handled
    },
    { priority, isActive: active }
  )
  return <></>
}

function BuiltinRoutes({ active, calls }: { active: string; calls: string[] }) {
  const route = (name: string) => () => calls.push(name)
  useCriticalInput(route("critical"), { isActive: active === "critical" })
  useModalInput(route("modal"), { isActive: active === "modal" })
  useModalBodyInput(route("modalBody"), { isActive: active === "modalBody" })
  useGlobalInput(route("global"), { isActive: active === "global" })
  useComposerInput(route("composer"), { isActive: active === "composer" })
  return <></>
}

describe("TuiInputProvider", () => {
  beforeEach(() => __resetInk())

  it("dispatches by priority and stops after a handled route", () => {
    const calls: string[] = []
    render(
      <TuiInputProvider>
        <Route name="composer" priority={100} calls={calls} />
        <Route name="modal" priority={400} calls={calls} />
      </TuiInputProvider>
    )
    act(() => __fireInput("x"))
    expect(calls).toEqual(["modal"])
  })

  it("falls through unhandled routes and ignores inactive routes", () => {
    const calls: string[] = []
    render(
      <TuiInputProvider>
        <Route name="composer" priority={100} calls={calls} />
        <Route name="global" priority={300} handled={false} calls={calls} />
        <Route name="hidden" priority={500} active={false} calls={calls} />
      </TuiInputProvider>
    )
    act(() => __fireInput("x"))
    expect(calls).toEqual(["global", "composer"])
  })

  it("lets conditional critical and global routes fall through", () => {
    const calls: string[] = []
    function ConditionalRoutes() {
      useCriticalInput(() => calls.push("critical"), { shouldHandle: (input) => input === "c" })
      useGlobalInput(() => calls.push("global"), { shouldHandle: (input) => input === "g" })
      useComposerInput(() => calls.push("composer"))
      return <></>
    }
    render(
      <TuiInputProvider>
        <ConditionalRoutes />
      </TuiInputProvider>
    )

    act(() => __fireInput("x"))
    act(() => __fireInput("g"))
    act(() => __fireInput("c"))
    expect(calls).toEqual(["composer", "global", "critical"])
  })

  it("uses newest-first ordering for equal priorities and unregisters on unmount", () => {
    const calls: string[] = []
    const view = render(
      <TuiInputProvider>
        <Route name="older" priority={400} calls={calls} />
        <Route name="newer" priority={400} calls={calls} />
      </TuiInputProvider>
    )
    act(() => __fireInput("x"))
    expect(calls).toEqual(["newer"])

    calls.length = 0
    view.rerender(
      <TuiInputProvider>
        <Route name="older" priority={400} calls={calls} />
      </TuiInputProvider>
    )
    act(() => __fireInput("x"))
    expect(calls).toEqual(["older"])
  })

  it.each(["critical", "modal", "modalBody", "global", "composer"])(
    "registers the %s built-in route",
    (active) => {
      const calls: string[] = []
      render(
        <TuiInputProvider>
          <BuiltinRoutes active={active} calls={calls} />
        </TuiInputProvider>
      )
      act(() => __fireInput("x"))
      expect(calls).toEqual([active])
    }
  )

  it("keeps isolated component tests working without the application provider", () => {
    const calls: string[] = []
    render(<BuiltinRoutes active="composer" calls={calls} />)
    act(() => __fireInput("x"))
    expect(calls).toEqual(["composer"])
  })
})

describe("bracketed paste routing (A01)", () => {
  beforeEach(() => __resetInk())

  function PasteRoutes({
    calls,
    modal,
    modalPaste,
  }: {
    calls: string[]
    modal?: boolean
    modalPaste?: boolean
  }) {
    useCriticalInput(() => calls.push("critical"), { shouldHandle: (_input, key) => key.escape })
    useModalInput((input) => calls.push(`modal-key:${input}`), {
      isActive: modal === true,
      ...(modalPaste ? { onPaste: (text: string) => void calls.push(`modal-paste:${text}`) } : {}),
    })
    useGlobalInput(() => calls.push("global"), { shouldHandle: (input) => input === "g" })
    useComposerInput((input) => calls.push(`composer-key:${input}`), {
      onPaste: (text) => void calls.push(`composer-paste:${text}`),
    })
    return <></>
  }

  it("never delivers a paste to a key handler: a modal without a text field drops it", () => {
    const calls: string[] = []
    render(
      <TuiInputProvider>
        <PasteRoutes calls={calls} modal />
      </TuiInputProvider>
    )
    for (const text of ["a", "y", "1", "\r", "line one\nline two"]) act(() => __firePaste(text))
    expect(calls).toEqual([])
  })

  it("hands a paste to the topmost text field and passes filtered routes", () => {
    const calls: string[] = []
    const view = render(
      <TuiInputProvider>
        <PasteRoutes calls={calls} modal modalPaste />
      </TuiInputProvider>
    )
    act(() => __firePaste("a"))
    expect(calls).toEqual(["modal-paste:a"])

    calls.length = 0
    view.rerender(
      <TuiInputProvider>
        <PasteRoutes calls={calls} />
      </TuiInputProvider>
    )
    act(() => __firePaste("g"))
    expect(calls).toEqual(["composer-paste:g"])
  })

  it("lets a global text field decline a paste so the composer receives it", () => {
    const calls: string[] = []
    function Routes({ finding }: { finding: boolean }) {
      useGlobalInput(() => calls.push("global"), {
        shouldHandle: () => false,
        onPaste: (text) => {
          if (!finding) return false
          calls.push(`find:${text}`)
          return true
        },
      })
      useComposerInput(() => calls.push("composer-key"), {
        onPaste: (text) => void calls.push(`composer-paste:${text}`),
      })
      return <></>
    }
    const view = render(
      <TuiInputProvider>
        <Routes finding />
      </TuiInputProvider>
    )
    act(() => __firePaste("needle"))
    view.rerender(
      <TuiInputProvider>
        <Routes finding={false} />
      </TuiInputProvider>
    )
    act(() => __firePaste("draft"))
    expect(calls).toEqual(["find:needle", "composer-paste:draft"])
  })

  it("keeps pastes off key handlers in isolated component tests too", () => {
    const calls: string[] = []
    render(<PasteRoutes calls={calls} modal />)
    act(() => __firePaste("a"))
    expect(calls).toEqual(["composer-paste:a"])
    expect(calls.some((call) => call.startsWith("modal-key"))).toBe(false)
  })
})

/** A paused-mode stdin like Ink's: data is pushed, then pulled with `read()`. */
function fakeStdin(): Readable {
  const stream = new Readable({ read() {} })
  stream.setEncoding("utf8")
  return stream
}

/** Drain the stream the way Ink's `readable` handler does. */
function drain(stream: Readable): string {
  let text = ""
  let chunk: string | null
  while ((chunk = stream.read() as string | null) !== null) text += chunk
  return text
}

describe("terminal focus reports (T26)", () => {
  it("pulls complete reports out of a chunk in order and leaves other input alone", () => {
    expect(extractFocusReports("\x1b[O\x1b[I")).toEqual({
      text: "",
      focus: ["out", "in"],
      carry: "",
    })
    expect(extractFocusReports("ab\x1b[Icd\x1b[A")).toEqual({
      text: "abcd\x1b[A",
      focus: ["in"],
      carry: "",
    })
    expect(extractFocusReports("plain")).toEqual({ text: "plain", focus: [], carry: "" })
  })

  it("holds a chunk-final ESC [ for the next read unless told not to", () => {
    expect(extractFocusReports("x\x1b[")).toEqual({ text: "x", focus: [], carry: "\x1b[" })
    expect(extractFocusReports("x\x1b[", false)).toEqual({ text: "x\x1b[", focus: [], carry: "" })
  })

  describe("stdin tap", () => {
    function tapped(opts?: { releaseMs?: number }) {
      const stream = fakeStdin()
      const focus: string[] = []
      const mouse: string[] = []
      const uninstall = installTerminalReportTap(
        stream,
        { focus: (event) => focus.push(event), mouse: (seq) => mouse.push(seq) },
        opts
      )
      return { stream, focus, mouse, uninstall }
    }

    it("routes focus and mouse reports and hands the remaining keys to Ink", () => {
      const { stream, focus, mouse, uninstall } = tapped()
      stream.push("a\x1b[Ob\x1b[<0;10;5M\x1b[Ic")
      expect(drain(stream)).toBe("abc")
      expect(focus).toEqual(["out", "in"])
      expect(mouse).toEqual(["\x1b[<0;10;5M"])
      uninstall()
    })

    it("passes report bytes inside bracketed paste to Ink, even across partial markers", () => {
      const literal = "\x1b[200~A\x1b[IB\x1b[<0;3;4M\x1b[O\x1b[201~"
      const payload = "\x1b[O" + literal + literal + "\x1b[I\x1b[<0;9;8M"
      for (const chunks of [[payload], [...payload]]) {
        const { stream, focus, mouse, uninstall } = tapped()
        let result = ""
        for (const chunk of chunks) {
          stream.push(chunk)
          result += drain(stream)
        }
        uninstall()
        expect(result).toBe(literal + literal)
        expect(mouse).toEqual(["\x1b[<0;9;8M"])
        expect(focus).toEqual(["out", "in"])
      }
    })

    it("preserves split UTF-8 code units adjacent to paste delimiters", () => {
      const body = Buffer.from("\x1b[200~中\x1b[I🧑\x1b[201~")
      const chunks = [body.subarray(0, 7), body.subarray(7, 13), body.subarray(13)]
      const stream = { read: (): Buffer | null => chunks.shift() ?? null }
      const focus = jest.fn()
      const uninstall = installTerminalReportTap(stream, { mouse: jest.fn(), focus })
      const received: Buffer[] = []
      let chunk: Buffer | null
      while ((chunk = stream.read()) !== null) received.push(chunk)
      uninstall()
      expect(Buffer.concat(received)).toEqual(body)
      expect(focus).not.toHaveBeenCalled()
    })

    it("applies a blur/focus pair delivered in one read in order", () => {
      const { stream, focus, uninstall } = tapped()
      stream.push("\x1b[O\x1b[I")
      expect(drain(stream)).toBe("")
      expect(focus).toEqual(["out", "in"])
      uninstall()
    })

    it("joins a focus report split across reads", () => {
      const { stream, focus, uninstall } = tapped()
      stream.push("x\x1b[")
      expect(drain(stream)).toBe("x")
      stream.push("Iy")
      expect(drain(stream)).toBe("y")
      expect(focus).toEqual(["in"])
      uninstall()
    })

    it("joins a mouse report split right after ESC [", () => {
      const { stream, mouse, uninstall } = tapped()
      stream.push("\x1b[")
      expect(drain(stream)).toBe("")
      stream.push("<0;3;4M")
      expect(drain(stream)).toBe("")
      expect(mouse).toEqual(["\x1b[<0;3;4M"])
      uninstall()
    })

    it("releases a lone ESC [ to Ink when no report follows", async () => {
      const { stream, focus, uninstall } = tapped({ releaseMs: 1 })
      stream.push("\x1b[")
      expect(drain(stream)).toBe("")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(drain(stream)).toBe("\x1b[")
      // The released pair is not held again; the tap keeps working afterwards.
      stream.push("\x1b[O")
      expect(drain(stream)).toBe("")
      expect(focus).toEqual(["out"])
      uninstall()
    })

    it("reports input for reads carrying keys or mouse reports, never for focus-only reads", () => {
      const stream = fakeStdin()
      const events: string[] = []
      const uninstall = installTerminalReportTap(stream, {
        focus: (event) => events.push(`focus:${event}`),
        mouse: () => events.push("mouse"),
        input: () => events.push("input"),
      })
      stream.push("a")
      drain(stream)
      stream.push("\x1b[O")
      drain(stream)
      // An arrival is noted before the report it carries is routed.
      stream.push("\x1b[<0;1;1M")
      drain(stream)
      stream.push("\x1b[A")
      drain(stream)
      // A report split across reads is one focus report and no input.
      stream.push("\x1b[")
      drain(stream)
      stream.push("I")
      drain(stream)
      expect(events).toEqual(["input", "focus:out", "input", "mouse", "input", "focus:in"])
      uninstall()
    })

    it("restores the original read on uninstall", () => {
      const stream = fakeStdin()
      const original = stream.read
      installTerminalReportTap(stream, { focus: () => {}, mouse: () => {} })()
      expect(stream.read).toBe(original)
    })
  })

  describe("input latency diagnostics", () => {
    afterEach(() => jest.restoreAllMocks())

    it("notes each stdin arrival and times each dispatched key until its frame is written", () => {
      const stdin = fakeStdin()
      jest.spyOn(ink, "useStdin").mockReturnValue({
        stdin,
        setRawMode: jest.fn(),
        isRawModeSupported: true,
        internal_exitOnCtrlC: false,
      } as unknown as ReturnType<typeof ink.useStdin>)
      const terminal = { write: jest.fn((_frame: string) => true) }
      const diagnostics = startTerminalDiagnostics(terminal)
      try {
        resetRenderDiagnostics()
        const calls: string[] = []
        render(
          <TuiInputProvider>
            <Route name="composer" priority={100} calls={calls} />
          </TuiInputProvider>
        )
        act(() => {
          stdin.push("x")
          drain(stdin)
          stdin.push("\x1b[O")
          drain(stdin)
        })
        act(() => __fireInput("x"))
        expect(calls).toEqual(["composer"])
        let report = snapshotRenderDiagnostics({})
        expect(report.input.queueDepth?.count).toBe(1)
        expect(report.input.handlerMs?.count).toBe(1)
        expect(report.input.echoMs).toBeNull()
        // A frame rendered before the key's update cannot show it (B06).
        diagnostics.stdout.write("stale frame")
        expect(snapshotRenderDiagnostics({}).input.echoMs).toBeNull()
        // Ink notifies its root's layout listeners on every commit; the
        // provider's probe hears it there (jsdom's root is the document).
        const root = document as unknown as { internal_layoutListeners?: Set<() => void> }
        expect(root.internal_layoutListeners?.size).toBe(1)
        act(() => root.internal_layoutListeners!.forEach((listener) => listener()))
        diagnostics.stdout.write("x█")
        report = snapshotRenderDiagnostics({})
        expect(report.input.echoMs?.count).toBe(1)
      } finally {
        diagnostics.stop()
      }
    })
  })

  describe("useTerminalFocus", () => {
    function FocusProbe() {
      const focused = useTerminalFocus()
      return <span>{focused === undefined ? "unknown" : focused ? "focused" : "blurred"}</span>
    }

    afterEach(() => jest.restoreAllMocks())

    it("is unknown until the first report, then follows every report", () => {
      const stdin = fakeStdin()
      jest.spyOn(ink, "useStdin").mockReturnValue({
        stdin,
        setRawMode: jest.fn(),
        isRawModeSupported: true,
        internal_exitOnCtrlC: false,
      } as unknown as ReturnType<typeof ink.useStdin>)
      render(
        <TuiInputProvider>
          <FocusProbe />
        </TuiInputProvider>
      )
      expect(screen.getByText("unknown")).toBeTruthy()
      act(() => {
        stdin.push("\x1b[O")
        drain(stdin)
      })
      expect(screen.getByText("blurred")).toBeTruthy()
      act(() => {
        stdin.push("\x1b[")
        drain(stdin)
        stdin.push("I")
        drain(stdin)
      })
      expect(screen.getByText("focused")).toBeTruthy()
      act(() => {
        stdin.push("\x1b[I\x1b[O")
        drain(stdin)
      })
      expect(screen.getByText("blurred")).toBeTruthy()
    })

    it("stays unknown without the application provider", () => {
      render(<FocusProbe />)
      expect(screen.getByText("unknown")).toBeTruthy()
    })
  })
})
