/**
 * @jest-environment jsdom
 *
 * Exercises the real injected overlay file (the same bytes Rust `include_str!`s)
 * by evaluating it against jsdom globals — no logic is duplicated here.
 */
import fs from "node:fs"
import path from "node:path"
import contract from "@cognia/companion-client/browser-agent-protocol.json"

const CODE = fs.readFileSync(path.join(__dirname, "overlay.injected.js"), "utf8")

type SelectionPayload = {
  selector: string
  domPath: string
  tagName: string
  id: string | null
  rect: { x: number; y: number; width: number; height: number }
  outerHTML: string
  text: string
  viewport?: { width: number; height: number }
  contentArea?: { selector: string; left: number; right: number; width: number; centerX: number }
  parentLayout?: {
    display: string
    flexDirection?: string
    gridTemplateColumns?: string
    gap?: string
    selector: string
  }
}

type OverlayApi = {
  abi: number
  cssSelector: (el: Element) => string
  domPath: (el: Element) => string
  buildPayload: (el: Element) => SelectionPayload
  isActive: () => boolean
  freeze: () => void
  unfreeze: () => void
  isFrozen: () => boolean
  drainSelection: () => string
  restoreSelection: () => void
  applySelectionBudget: (payload: Record<string, unknown>, count: number) => Record<string, unknown>
  intersects: (
    rect: DOMRect,
    area: { x: number; y: number; width: number; height: number }
  ) => boolean
  marqueeTargets: (area: { x: number; y: number; width: number; height: number }) => Element[]
  buildTextSelection: () => { element: Element; payload: Record<string, unknown> } | null
  selectedElements: () => Element[]
  selectedPayloads: () => Record<string, unknown>[]
  snapshot: (options: unknown) => string
  find: (
    query: string,
    options?: { forward?: boolean; matchCase?: boolean }
  ) => { matches: number; index: number }
  findClear: () => { matches: number; index: number }
}

function install(): OverlayApi {
  // Initialization scripts re-run per document load; reset the idempotency flag.
  delete (window as unknown as Record<string, unknown>).__cogniaOverlayInstalled
  // Indirect eval runs in global scope so `window`/`document` bind to jsdom.
  ;(0, eval)(CODE)
  return (window as unknown as { __cogniaOverlay: OverlayApi }).__cogniaOverlay
}

it("matches the published Browser Companion overlay ABI", () => {
  expect(install().abi).toBe(contract.overlayAbi)
})

beforeEach(() => {
  document.body.innerHTML = ""
  sessionStorage.clear()
  delete (window as unknown as Record<string, unknown>).__cogniaSignal
  delete (window as unknown as Record<string, unknown>).__cogniaSetSelectMode
})

it("flags only a real snapshot overflow, including the last shadow tree", () => {
  const api = install()
  document.body.innerHTML = "<button>ok</button>".repeat(2000) + '<div id="last"></div>'
  const shadow = document.getElementById("last")!.attachShadow({ mode: "open" })
  shadow.innerHTML = "<button hidden>skip</button>"
  expect(api.snapshot({})).not.toHaveProperty("truncated")
  shadow.innerHTML = "<button>extra</button>"
  const snapshot = api.snapshot({}) as unknown as { nodes: unknown[]; truncated?: boolean }
  expect(snapshot.nodes).toHaveLength(2000)
  expect(snapshot.truncated).toBe(true)
})

describe("overlay.injected find-in-page", () => {
  // jsdom has no CSS Custom Highlight API, so these exercise the <mark> fallback.
  it("wraps matches in <mark> and reports the count", () => {
    document.body.innerHTML = `<p>alpha beta alpha gamma</p>`
    const api = install()
    expect(api.find("alpha")).toEqual({ matches: 2, index: 0 })
    expect(document.querySelectorAll("mark[data-cognia-find]")).toHaveLength(2)
    expect(document.querySelectorAll("mark[data-cognia-find-current]")).toHaveLength(1)
  })

  it("is case-insensitive by default and case-sensitive on request", () => {
    document.body.innerHTML = `<p>Foo foo FOO</p>`
    const api = install()
    expect(api.find("foo").matches).toBe(3)
    expect(api.find("foo", { matchCase: true }).matches).toBe(1)
  })

  it("advances and rewinds the current match without re-wrapping", () => {
    document.body.innerHTML = `<p>x x x</p>`
    const api = install()
    expect(api.find("x")).toEqual({ matches: 3, index: 0 })
    expect(api.find("x")).toEqual({ matches: 3, index: 1 })
    expect(api.find("x")).toEqual({ matches: 3, index: 2 })
    expect(api.find("x")).toEqual({ matches: 3, index: 0 })
    expect(api.find("x", { forward: false })).toEqual({ matches: 3, index: 2 })
    expect(document.querySelectorAll("mark[data-cognia-find]")).toHaveLength(3)
  })

  it("restores the original DOM text when cleared", () => {
    document.body.innerHTML = `<p>hello world</p>`
    const api = install()
    api.find("world")
    expect(document.querySelector("mark[data-cognia-find]")).not.toBeNull()
    expect(api.findClear()).toEqual({ matches: 0, index: 0 })
    expect(document.querySelector("mark[data-cognia-find]")).toBeNull()
    expect(document.querySelector("p")!.textContent).toBe("hello world")
  })

  it("skips script/style text and reports zero for an absent query", () => {
    document.body.innerHTML = `<style>.a{color:red}</style><p>visible</p>`
    const api = install()
    expect(api.find("color").matches).toBe(0)
    expect(api.find("nope")).toEqual({ matches: 0, index: 0 })
    expect(api.find("visible").matches).toBe(1)
  })

  it("clears highlights when the query becomes empty", () => {
    document.body.innerHTML = `<p>keep keep</p>`
    const api = install()
    expect(api.find("keep").matches).toBe(2)
    expect(api.find("")).toEqual({ matches: 0, index: 0 })
    expect(document.querySelectorAll("mark[data-cognia-find]")).toHaveLength(0)
  })
})

describe("overlay.injected cssSelector", () => {
  it("anchors on the nearest ancestor id", () => {
    document.body.innerHTML = `<main id="root"><section><button>go</button></section></main>`
    const api = install()
    const btn = document.querySelector("button")!
    expect(api.cssSelector(btn)).toBe("#root > section > button")
  })

  it("uses nth-of-type to disambiguate siblings", () => {
    document.body.innerHTML = `<ul><li>a</li><li>b</li><li>c</li></ul>`
    const api = install()
    const third = document.querySelectorAll("li")[2]
    expect(api.cssSelector(third)).toBe("body > ul > li:nth-of-type(3)")
  })

  it("returns empty string for non-elements", () => {
    const api = install()
    expect(api.cssSelector(document.createTextNode("x") as unknown as Element)).toBe("")
  })
})

describe("overlay.injected domPath", () => {
  it("renders a short readable path with id/class", () => {
    document.body.innerHTML = `<div class="card"><button id="submit">ok</button></div>`
    const api = install()
    const btn = document.querySelector("button")!
    expect(api.domPath(btn)).toBe("div.card > button#submit")
  })
})

describe("overlay.injected buildPayload", () => {
  it("captures selector, dom path, tag, text and truncates html", () => {
    document.body.innerHTML = `<div class="card"><button id="submit">Click me</button></div>`
    const api = install()
    const btn = document.querySelector("button")!
    const payload = api.buildPayload(btn)
    expect(payload.tagName).toBe("button")
    expect(payload.id).toBe("submit")
    expect(payload.selector).toBe("#submit")
    expect(payload.text).toBe("Click me")
    expect(payload.outerHTML).toContain("<button")
  })

  it("captures flex parent and main content layout", () => {
    document.body.innerHTML = `<main style="display:flex;flex-direction:column;gap:24px"><button>Go</button></main>`
    const main = document.querySelector("main")!
    Object.defineProperty(main, "getBoundingClientRect", {
      value: () => ({ left: 220, right: 1420, top: 0, bottom: 900, width: 1200, height: 900 }),
    })
    const payload = install().buildPayload(document.querySelector("button")!)
    expect(payload.parentLayout).toMatchObject({
      display: "flex",
      flexDirection: "column",
      gap: "24px",
    })
    expect(payload.contentArea).toEqual({
      selector: "body > main",
      left: 220,
      right: 1420,
      width: 1200,
      centerX: 820,
    })
    expect(payload.viewport).toEqual({ width: window.innerWidth, height: window.innerHeight })
  })

  it("captures grid-specific parent fields only", () => {
    document.body.innerHTML = `<div style="display:grid;grid-template-columns:1fr 2fr;gap:8px"><span>Go</span></div>`
    const payload = install().buildPayload(document.querySelector("span")!)
    expect(payload.parentLayout).toMatchObject({
      display: "grid",
      gridTemplateColumns: "1fr 2fr",
      gap: "8px",
    })
    expect(payload.parentLayout).not.toHaveProperty("flexDirection")
  })

  it("omits parent layout when the parent is not flex or grid", () => {
    document.body.innerHTML = `<div><span>Go</span></div>`
    expect(install().buildPayload(document.querySelector("span")!).parentLayout).toBeUndefined()
  })
})

describe("overlay.injected multi/area/text selection", () => {
  it("accumulates shift-clicked elements and removes only the requested panel item", () => {
    document.body.innerHTML = `<button id="a">A</button><button id="b">B</button>`
    const api = install()
    ;(window as unknown as { __cogniaSignal: () => void }).__cogniaSignal = () => {}
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    document
      .getElementById("a")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
    document
      .getElementById("b")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
    expect(api.selectedElements()).toEqual([
      document.getElementById("a"),
      document.getElementById("b"),
    ])
    expect(document.querySelectorAll("[data-cognia-select-box]")).toHaveLength(2)
    ;(document.querySelector('[data-cognia-remove="0"]') as HTMLButtonElement).click()
    expect(api.selectedElements()).toEqual([document.getElementById("b")])
    expect(api.selectedPayloads()).toHaveLength(1)
  })

  it("uses strict rectangle intersection math for marquee candidates", () => {
    const api = install()
    const rect = { left: 10, right: 30, top: 10, bottom: 30 } as DOMRect
    expect(api.intersects(rect, { x: 20, y: 20, width: 20, height: 20 })).toBe(true)
    expect(api.intersects(rect, { x: 30, y: 10, width: 20, height: 20 })).toBe(false)
  })

  it("creates an element-less area payload when a drag intersects nothing", () => {
    const api = install()
    const signals: unknown[] = []
    ;(window as unknown as { __cogniaSignal: (value: unknown) => void }).__cogniaSignal = (value) =>
      signals.push(value)
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    document.body.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 })
    )
    document.body.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: 110, clientY: 70 })
    )
    document.body.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: 110, clientY: 70 })
    )
    expect(api.selectedPayloads()[0]).toMatchObject({
      kind: "area",
      selector: "",
      rect: { x: 10, y: 20, width: 100, height: 50 },
    })
    expect(signals.at(-1)).toMatchObject({ count: 1 })
  })

  it("extracts selected text from the window Range", () => {
    document.body.innerHTML = `<p id="copy">alpha beta gamma</p>`
    const api = install()
    const text = document.getElementById("copy")!.firstChild!
    const range = document.createRange()
    range.setStart(text, 6)
    range.setEnd(text, 10)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    expect(api.buildTextSelection()!.payload).toMatchObject({ kind: "text", selectedText: "beta" })
  })

  it("scales outerHTML detail with N and discloses the reduction", () => {
    const api = install()
    const payload = api.applySelectionBudget({ outerHTML: "x".repeat(5000) }, 5)
    expect((payload.outerHTML as string).length).toBe(801)
    expect(payload.detailReduced).toEqual({
      selectionCount: 5,
      outerHTMLLimit: 800,
      reason: "multi-selection-budget",
    })
  })

  it("resolves a current snapshot ref and rejects an unknown ref", () => {
    document.body.innerHTML = `<button id="go">Go</button>`
    const api = install()
    const snapshot = api.snapshot({}) as unknown as { nodes: Array<{ ref: string }> }
    const ref = snapshot.nodes[0].ref
    const selectionForRef = (
      window as unknown as { __cogniaSelectionForRef: (value: string) => string }
    ).__cogniaSelectionForRef
    expect(JSON.parse(selectionForRef(ref))).toMatchObject({
      ok: true,
      selection: { selector: "#go" },
    })
    expect(JSON.parse(selectionForRef("stale"))).toMatchObject({ ok: false, selection: null })
  })
})

it("rearms after a normal first pick and then shift-adds a second target", () => {
  document.body.innerHTML = `<button id="a">A</button><button id="b">B</button>`
  const api = install()
  ;(window as unknown as { __cogniaSignal: () => void }).__cogniaSignal = () => {}
  const setMode = (window as unknown as { __cogniaSetSelectMode: (on: boolean) => void })
    .__cogniaSetSelectMode
  setMode(true)
  document.getElementById("a")!.click()
  setMode(true)
  document
    .getElementById("b")!
    .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
  const drained = JSON.parse(api.drainSelection())
  expect(drained.selections.map((selection: SelectionPayload) => selection.id)).toEqual(["a", "b"])
})

it("marquee keeps useful leaf targets without their ancestry or button internals", () => {
  document.body.innerHTML = `<main><section><button id="go"><span>Go</span></button></section></main>`
  for (const element of Array.from(document.querySelectorAll("*"))) {
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }),
    })
  }
  const targets = install().marqueeTargets({ x: 0, y: 0, width: 100, height: 40 })
  expect(targets.map((target) => target.id || target.tagName.toLowerCase())).toEqual(["go"])
})

describe("overlay.injected freeze", () => {
  it("injects/removes pause CSS and exposes frozen state", () => {
    const api = install()
    api.freeze()
    expect(api.isFrozen()).toBe(true)
    expect(document.querySelector("style[data-cognia-chrome='freeze']")?.textContent).toContain(
      "animation-play-state:paused"
    )
    api.unfreeze()
    expect(api.isFrozen()).toBe(false)
    expect(document.querySelector("style[data-cognia-chrome='freeze']")).toBeNull()
  })

  it("pauses and restores only running WAAPI animations", () => {
    const running = {
      playState: "running",
      effect: { target: document.body },
      pause: jest.fn(),
      play: jest.fn(),
    }
    const finished = {
      playState: "finished",
      effect: { target: document.body },
      pause: jest.fn(),
      play: jest.fn(),
    }
    Object.defineProperty(document, "getAnimations", {
      configurable: true,
      value: () => [running, finished],
    })
    const api = install()
    api.freeze()
    expect(running.pause).toHaveBeenCalledTimes(1)
    expect(finished.pause).not.toHaveBeenCalled()
    api.unfreeze()
    expect(running.play).toHaveBeenCalledTimes(1)
    expect(finished.play).not.toHaveBeenCalled()
    Reflect.deleteProperty(document, "getAnimations")
  })

  it("watchdog self-heals a stuck freeze", () => {
    jest.useFakeTimers()
    const api = install()
    api.freeze()
    jest.advanceTimersByTime(3000)
    expect(api.isFrozen()).toBe(false)
    jest.useRealTimers()
  })

  it("preserves string timeout and interval callbacks", () => {
    jest.useFakeTimers()
    install()
    ;(window as unknown as Record<string, unknown>).__timerStringRuns = 0
    window.setTimeout("window.__timerStringRuns += 1" as unknown as TimerHandler, 10)
    const interval = window.setInterval(
      "window.__timerStringRuns += 1" as unknown as TimerHandler,
      10
    )
    jest.advanceTimersByTime(10)
    window.clearInterval(interval)
    expect((window as unknown as Record<string, unknown>).__timerStringRuns).toBe(2)
    jest.useRealTimers()
  })

  it("replays a string timeout queued while frozen", () => {
    jest.useFakeTimers()
    const api = install()
    ;(window as unknown as Record<string, unknown>).__frozenStringRuns = 0
    window.setTimeout("window.__frozenStringRuns += 1" as unknown as TimerHandler, 10)
    api.freeze()
    jest.advanceTimersByTime(10)
    expect((window as unknown as Record<string, unknown>).__frozenStringRuns).toBe(0)
    api.unfreeze()
    expect((window as unknown as Record<string, unknown>).__frozenStringRuns).toBe(1)
    jest.useRealTimers()
  })

  it("acknowledges freeze only after two original frames and a settle timer", async () => {
    const frames: FrameRequestCallback[] = []
    const originalRaf = window.requestAnimationFrame
    jest.useFakeTimers()
    window.requestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    try {
      install()
      const pending = (
        window as unknown as { __cogniaSetFrozen: (on: boolean) => Promise<string> }
      ).__cogniaSetFrozen(true)
      let settled = false
      pending.then(() => {
        settled = true
      })
      expect(frames).toHaveLength(1)
      frames.shift()!(1)
      expect(frames).toHaveLength(1)
      frames.shift()!(2)
      await Promise.resolve()
      expect(settled).toBe(false)
      await jest.advanceTimersByTimeAsync(16)
      await expect(pending).resolves.toContain('"ok":true')
      ;(window as unknown as { __cogniaSetFrozen: (on: boolean) => string }).__cogniaSetFrozen(
        false
      )
    } finally {
      window.requestAnimationFrame = originalRaf
      jest.useRealTimers()
    }
  })
})

describe("overlay.injected select mode", () => {
  it("signals then drains a buffered payload and auto-disables", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = install()
    const received: Array<{ count: number; generation: number }> = []
    ;(
      window as unknown as { __cogniaSignal: (p: { count: number; generation: number }) => void }
    ).__cogniaSignal = (p) => received.push(p)
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    expect(api.isActive()).toBe(true)

    document.getElementById("go")!.click()

    expect(received.at(-1)).toMatchObject({ count: 1, generation: 1 })
    const drained = JSON.parse(api.drainSelection())
    expect(drained.ok).toBe(true)
    expect(drained.selections[0].selector).toBe("#go")
    expect(JSON.parse(api.drainSelection()).selections).toEqual([])
    expect(api.isActive()).toBe(false) // disables itself after a pick
  })

  it("restores, caps, and re-signals a fresh buffered selection", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-07-16T00:00:00Z"))
    const signal = jest.fn()
    ;(window as unknown as { __cogniaSignal: typeof signal }).__cogniaSignal = signal
    sessionStorage.setItem(
      "__cognia_selection_buffer",
      JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        generation: 7,
        selections: Array.from({ length: 25 }, (_, index) => ({
          selector: `#restored-${index}`,
          domPath: "button",
          tagName: "button",
          id: null,
          classes: null,
          rect: { x: 0, y: 0, width: 1, height: 1 },
          outerHTML: "<button></button>",
          text: "",
          pageUrl: "http://localhost/",
          pageTitle: "",
        })),
      })
    )
    const api = install()
    await jest.runOnlyPendingTimersAsync()
    expect(signal).toHaveBeenCalledWith({ count: 20, generation: 7 })
    const selections = JSON.parse(api.drainSelection()).selections
    expect(selections).toHaveLength(20)
    expect(selections[0].selector).toBe("#restored-5")
    expect(sessionStorage.getItem("__cognia_selection_buffer")).toBeNull()
    jest.useRealTimers()
  })

  it("expires and cleans up a stale buffered selection", () => {
    sessionStorage.setItem(
      "__cognia_selection_buffer",
      JSON.stringify({ version: 1, savedAt: Date.now() - 120001, generation: 2, selections: [{}] })
    )
    const api = install()
    expect(JSON.parse(api.drainSelection()).selections).toEqual([])
    expect(sessionStorage.getItem("__cognia_selection_buffer")).toBeNull()
  })

  it("does not emit when inactive", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    install()
    const fn = jest.fn()
    ;(window as unknown as { __cogniaSignal: typeof fn }).__cogniaSignal = fn
    document.getElementById("go")!.click()
    expect(fn).not.toHaveBeenCalled()
  })

  it("Escape cancels select mode", () => {
    install()
    const setMode = (window as unknown as { __cogniaSetSelectMode: (on: boolean) => void })
      .__cogniaSetSelectMode
    const api = (window as unknown as { __cogniaOverlay: OverlayApi }).__cogniaOverlay
    setMode(true)
    expect(api.isActive()).toBe(true)
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(api.isActive()).toBe(false)
  })
})

type Win = Record<string, unknown> & {
  __cogniaSnapshot: (optsJson?: string) => string
  __cogniaAct: (ref: string, action: string, argsJson: string) => string
  __cogniaDrainConsole: () => string
  __cogniaDrainNetwork: () => string
  __cogniaHasText: (text: string) => boolean
  __cogniaHasSelector: (selector: string) => boolean
  __cogniaOverlay: {
    resolveRef: (ref: string) => unknown
    installNetworkHook: () => void
    hasText: (text: string) => boolean
    parseKeyChord: (raw: string) => {
      ctrlKey: boolean
      shiftKey: boolean
      altKey: boolean
      metaKey: boolean
      key: string
    }
    networkState: () => { pending: number; completed: number }
    absoluteHttpUrl: (u: string) => string | null
    navTo: (u: string) => boolean
    makeWindowStub: () => {
      closed: boolean
      close: () => void
      location: { href: string; assign: (u: string) => boolean }
    }
    scheduleNavReport: (intent?: string) => void
    signalLoaded: () => void
    installLoadHook: () => void
  }
}

function win(): Win {
  return window as unknown as Win
}

describe("__cogniaSnapshot", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <button id="go">Go</button>
      <input type="text" value="hi" />
      <a href="#">link</a>
    `
    install()
  })

  it("emits a generation + ref'd interactive nodes", () => {
    const parsed = JSON.parse(win().__cogniaSnapshot())
    expect(parsed.ok).toBe(true)
    expect(parsed.snapshot.generation).toBeGreaterThan(0)
    const roles = parsed.snapshot.nodes.map((n: { role: string }) => n.role)
    expect(roles).toEqual(expect.arrayContaining(["button", "textbox", "link"]))
    const button = parsed.snapshot.nodes.find((n: { role: string }) => n.role === "button")
    expect(button.name).toBe("Go")
    expect(typeof button.ref).toBe("string")
  })

  it("resolves a ref back to its element", () => {
    const parsed = JSON.parse(win().__cogniaSnapshot())
    const ref = parsed.snapshot.nodes[0].ref
    expect(win().__cogniaOverlay.resolveRef(ref)).toBeInstanceOf(HTMLElement)
  })
})

describe("__cogniaAct", () => {
  beforeEach(() => {
    document.body.innerHTML = `<input id="n" type="text" /><button id="b">B</button>`
    install()
  })
  function refFor(role: string) {
    const snap = JSON.parse(win().__cogniaSnapshot()).snapshot
    return snap.nodes.find((n: { role: string }) => n.role === role).ref
  }
  it("fills an input via the native setter and fires input/change", () => {
    const fired: string[] = []
    const input = document.getElementById("n") as HTMLInputElement
    input.addEventListener("input", () => fired.push("input"))
    input.addEventListener("change", () => fired.push("change"))
    const res = JSON.parse(
      win().__cogniaAct(refFor("textbox"), "fill", JSON.stringify({ text: "abc" }))
    )
    expect(res.ok).toBe(true)
    expect(input.value).toBe("abc")
    expect(fired).toEqual(["input", "change"])
  })
  it("clicks a button", () => {
    let clicked = false
    document.getElementById("b")!.addEventListener("click", () => (clicked = true))
    const res = JSON.parse(win().__cogniaAct(refFor("button"), "click", "{}"))
    expect(res.ok).toBe(true)
    expect(clicked).toBe(true)
  })
  it("replays the native click-click-dblclick sequence", () => {
    const button = document.getElementById("b") as HTMLButtonElement
    const events: string[] = []
    button.addEventListener("click", () => events.push("click"))
    button.addEventListener("dblclick", () => events.push("dblclick"))

    const res = JSON.parse(win().__cogniaAct(refFor("button"), "double_click", "{}"))

    expect(res.ok).toBe(true)
    expect(events).toEqual(["click", "click", "dblclick"])
  })
  it("returns an error for an unknown ref", () => {
    const res = JSON.parse(win().__cogniaAct("e999", "click", "{}"))
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/ref/i)
  })

  it("applies modifier flags to a click", () => {
    let mods: { ctrl: boolean; shift: boolean } | null = null
    document.getElementById("b")!.addEventListener("click", (e) => {
      mods = { ctrl: (e as MouseEvent).ctrlKey, shift: (e as MouseEvent).shiftKey }
    })
    JSON.parse(
      win().__cogniaAct(refFor("button"), "click", JSON.stringify({ modifiers: ["ctrl", "shift"] }))
    )
    expect(mods).toEqual({ ctrl: true, shift: true })
  })
})

describe("__cogniaAct key", () => {
  beforeEach(() => {
    document.body.innerHTML = `<input id="n" type="text" />`
    install()
  })
  function refFor(role: string) {
    const snap = JSON.parse(win().__cogniaSnapshot()).snapshot
    return snap.nodes.find((n: { role: string }) => n.role === role).ref
  }

  it("dispatches a named key with keydown/keyup on the ref'd element", () => {
    const seen: Array<{ type: string; key: string }> = []
    const input = document.getElementById("n")!
    input.addEventListener("keydown", (e) =>
      seen.push({ type: "down", key: (e as KeyboardEvent).key })
    )
    input.addEventListener("keyup", (e) => seen.push({ type: "up", key: (e as KeyboardEvent).key }))
    const res = JSON.parse(
      win().__cogniaAct(refFor("textbox"), "key", JSON.stringify({ key: "Enter" }))
    )
    expect(res.ok).toBe(true)
    expect(seen).toEqual([
      { type: "down", key: "Enter" },
      { type: "up", key: "Enter" },
    ])
  })

  it("sets modifier flags for a chord", () => {
    let mod: { ctrl: boolean; key: string } | null = null
    document.addEventListener("keydown", (e) => {
      mod = { ctrl: (e as KeyboardEvent).ctrlKey, key: (e as KeyboardEvent).key }
    })
    JSON.parse(win().__cogniaAct("", "key", JSON.stringify({ key: "ctrl+a" })))
    expect(mod).toEqual({ ctrl: true, key: "a" })
  })

  it("emits keypress for a printable char without modifiers", () => {
    const types: string[] = []
    document.addEventListener("keypress", () => types.push("keypress"))
    JSON.parse(win().__cogniaAct("", "key", JSON.stringify({ key: "x" })))
    expect(types).toEqual(["keypress"])
  })

  it("returns an error for an unparseable chord", () => {
    const res = JSON.parse(win().__cogniaAct("", "key", JSON.stringify({ key: "ctrl+" })))
    expect(res.ok).toBe(false)
  })
})

describe("__cogniaAct scroll", () => {
  beforeEach(() => {
    document.body.innerHTML = `<button id="b">B</button>`
    install()
  })
  it("scrolls a ref'd element into view", () => {
    const snap = JSON.parse(win().__cogniaSnapshot()).snapshot
    const ref = snap.nodes[0].ref
    let scrolled = false
    ;(win().__cogniaOverlay.resolveRef(ref) as HTMLElement).scrollIntoView = () => {
      scrolled = true
    }
    const res = JSON.parse(win().__cogniaAct(ref, "scroll", "{}"))
    expect(res.ok).toBe(true)
    expect(scrolled).toBe(true)
  })
  it("page-scrolls by direction without a ref", () => {
    const calls: Array<[number, number]> = []
    ;(window as unknown as { scrollBy: (x: number, y: number) => void }).scrollBy = (x, y) =>
      calls.push([x, y])
    const res = JSON.parse(
      win().__cogniaAct("", "scroll", JSON.stringify({ direction: "down", amount: 300 }))
    )
    expect(res.ok).toBe(true)
    expect(calls).toEqual([[0, 300]])
  })
  it("rejects an unknown direction", () => {
    const res = JSON.parse(
      win().__cogniaAct("", "scroll", JSON.stringify({ direction: "sideways" }))
    )
    expect(res.ok).toBe(false)
  })
})

describe("parseKeyChord", () => {
  it("canonicalizes modifier aliases and a main key", () => {
    install()
    const chord = win().__cogniaOverlay.parseKeyChord("control+shift+t")
    expect(chord).toMatchObject({ ctrlKey: true, shiftKey: true, key: "t" })
  })
  it("maps named keys", () => {
    install()
    expect(win().__cogniaOverlay.parseKeyChord("pgdn")).toMatchObject({ key: "PageDown" })
    expect(win().__cogniaOverlay.parseKeyChord("F5")).toMatchObject({ key: "F5" })
  })
  it("throws on two main keys", () => {
    install()
    expect(() => win().__cogniaOverlay.parseKeyChord("a+b")).toThrow(/more than one/)
  })
})

describe("snapshot richness", () => {
  it("descends shadow DOM", () => {
    install()
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = host.attachShadow({ mode: "open" })
    root.innerHTML = `<button>Shadow Btn</button>`
    const snap = JSON.parse(win().__cogniaSnapshot()).snapshot
    const names = snap.nodes.map((n: { name: string }) => n.name)
    expect(names).toContain("Shadow Btn")
  })

  it("includes salient text only when includeText is set", () => {
    document.body.innerHTML = `<h1>Title Here</h1><button>Go</button>`
    install()
    const lean = JSON.parse(win().__cogniaSnapshot()).snapshot
    expect(lean.nodes.some((n: { role: string }) => n.role === "heading")).toBe(false)
    const rich = JSON.parse(win().__cogniaSnapshot(JSON.stringify({ includeText: true }))).snapshot
    const heading = rich.nodes.find((n: { role: string }) => n.role === "heading")
    expect(heading.name).toBe("Title Here")
  })
})

describe("hasSelector + networkState", () => {
  it("reports selector presence", () => {
    document.body.innerHTML = `<div class="ready"></div>`
    install()
    expect(win().__cogniaHasSelector(".ready")).toBe(true)
    expect(win().__cogniaHasSelector(".missing")).toBe(false)
  })

  it("tracks pending and completed fetch counts", async () => {
    install()
    let resolveFetch: (v: { status: number; ok: boolean }) => void = () => {}
    ;(window as unknown as { fetch: unknown }).fetch = () =>
      new Promise((r) => {
        resolveFetch = r
      })
    win().__cogniaOverlay.installNetworkHook()
    const p = (window as unknown as { fetch: () => Promise<unknown> }).fetch()
    expect(win().__cogniaOverlay.networkState().pending).toBe(1)
    resolveFetch({ status: 200, ok: true })
    await p
    const st = win().__cogniaOverlay.networkState()
    expect(st.pending).toBe(0)
    expect(st.completed).toBe(1)
  })
})

describe("console + network capture", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
    install()
  })
  it("buffers console.error and drains it", () => {
    console.error("boom", 42)
    const entries = JSON.parse(win().__cogniaDrainConsole())
    const last = entries[entries.length - 1]
    expect(last.level).toBe("error")
    expect(last.text).toContain("boom")
    expect(JSON.parse(win().__cogniaDrainConsole())).toHaveLength(0)
  })
  it("keeps an Error's name, message, stack and cause instead of {}", () => {
    const err = new Error("outer failure", { cause: new TypeError("inner failure") })
    console.error("request failed", err)
    const last = JSON.parse(win().__cogniaDrainConsole()).pop()
    expect(last.text).toContain("request failed")
    expect(last.text).toContain("Error: outer failure")
    expect(last.text).toContain("Caused by: TypeError: inner failure")
    expect(last.text).not.toContain("{}")
  })

  it("marks values it cannot serialize instead of dropping them", () => {
    const loop: Record<string, unknown> = { a: 1 }
    loop.self = loop
    console.warn(loop, BigInt(7), { nested: new Error("deep") })
    const last = JSON.parse(win().__cogniaDrainConsole()).pop()
    expect(last.text).toContain("[unserializable [object Object]]")
    expect(last.text).toContain("7n")
    expect(last.text).toContain("Error: deep")
  })

  it("detects visible page text via __cogniaHasText", () => {
    document.body.innerHTML = `<p>Loading complete</p>`
    install()
    expect(win().__cogniaHasText("Loading complete")).toBe(true)
    expect(win().__cogniaHasText("nope")).toBe(false)
  })

  it("records a fetch call", async () => {
    ;(window as unknown as { fetch: unknown }).fetch = () =>
      Promise.resolve({ status: 200, ok: true })
    win().__cogniaOverlay.installNetworkHook()
    await (window as unknown as { fetch: (u: string, i: unknown) => Promise<unknown> }).fetch(
      "https://x.test/api",
      { method: "POST" }
    )
    const net = JSON.parse(win().__cogniaDrainNetwork())
    expect(net[net.length - 1]).toMatchObject({
      url: "https://x.test/api",
      method: "POST",
      status: 200,
      ok: true,
    })
  })
})

describe("network timing", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
    install()
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("times a request with the clock, not the event counter", async () => {
    let now = 1_000
    jest.spyOn(performance, "now").mockImplementation(() => now)
    let resolve: (value: unknown) => void = () => undefined
    ;(window as unknown as { fetch: unknown }).fetch = () =>
      new Promise((r) => {
        resolve = r
      })
    win().__cogniaOverlay.installNetworkHook()
    const pending = (window as unknown as { fetch: (u: string) => Promise<unknown> }).fetch(
      "https://x.test/slow"
    )
    // Unrelated console activity while the request is open must not count.
    for (let i = 0; i < 10; i++) console.log("noise", i)
    now += 121
    resolve({ status: 200, ok: true })
    await pending
    const net = JSON.parse(win().__cogniaDrainNetwork())
    expect(net[net.length - 1]).toMatchObject({ url: "https://x.test/slow", durationMs: 121 })
  })
})

describe("navigation plumbing", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
    delete (window as unknown as Record<string, unknown>).__cogniaNavTo
    delete (window as unknown as Record<string, unknown>).__cogniaSignalNav
    install()
  })

  it("absoluteHttpUrl resolves relative urls and rejects non-http schemes", () => {
    const api = win().__cogniaOverlay
    expect(api.absoluteHttpUrl("/next")).toBe("http://localhost/next")
    expect(api.absoluteHttpUrl("https://example.com/a")).toBe("https://example.com/a")
    expect(api.absoluteHttpUrl("javascript:alert(1)")).toBeNull()
    expect(api.absoluteHttpUrl("file:///etc/passwd")).toBeNull()
  })

  it("window.open navigates in-view and returns a live stub", () => {
    const navTo = jest.fn()
    ;(window as unknown as Record<string, unknown>).__cogniaNavTo = navTo
    const stub = window.open("https://example.com/popup") as unknown as {
      closed: boolean
      close: () => void
      location: { href: string }
    }
    expect(navTo).toHaveBeenCalledWith("https://example.com/popup")
    expect(stub).not.toBeNull()
    // Deferred-popup pattern: writing the stub's location navigates in-view.
    stub.location.href = "https://example.com/deferred"
    expect(navTo).toHaveBeenCalledWith("https://example.com/deferred")
    stub.close()
    expect(stub.closed).toBe(true)
  })

  it("window.open without a url only returns the stub", () => {
    const navTo = jest.fn()
    ;(window as unknown as Record<string, unknown>).__cogniaNavTo = navTo
    const stub = window.open()
    expect(stub).not.toBeNull()
    expect(navTo).not.toHaveBeenCalled()
  })

  it("rewrites target=_blank anchor clicks to in-view navigation", () => {
    const navTo = jest.fn()
    ;(window as unknown as Record<string, unknown>).__cogniaNavTo = navTo
    document.body.innerHTML = `<a href="https://example.com/out" target="_blank"><span>out</span></a>`
    const span = document.querySelector("span")!
    span.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(navTo).toHaveBeenCalledWith("https://example.com/out")
  })

  it("leaves _blank clicks alone when the page already handled them", () => {
    const navTo = jest.fn()
    ;(window as unknown as Record<string, unknown>).__cogniaNavTo = navTo
    document.body.innerHTML = `<a href="https://example.com/out" target="_blank">out</a>`
    const a = document.querySelector("a")!
    a.addEventListener("click", (e) => e.preventDefault())
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(navTo).not.toHaveBeenCalled()
  })

  it("ignores normal (non-_blank) anchor clicks", () => {
    const navTo = jest.fn()
    ;(window as unknown as Record<string, unknown>).__cogniaNavTo = navTo
    document.body.innerHTML = `<a href="https://example.com/self">self</a>`
    document
      .querySelector("a")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(navTo).not.toHaveBeenCalled()
  })

  it("reports SPA pushState url changes (debounced, deduped)", () => {
    jest.useFakeTimers()
    try {
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalNav = signal
      window.history.pushState({}, "", "/spa-page")
      window.history.replaceState({}, "", "/spa-page-2")
      jest.advanceTimersByTime(200)
      expect(signal).toHaveBeenCalledTimes(1)
      // A push inside the window outranks the replace that followed it — the
      // stack did grow, so the renderer must not overwrite its current entry.
      expect(signal).toHaveBeenCalledWith({
        url: "http://localhost/spa-page-2",
        intent: "push",
      })
      // No further URL change → no further report.
      jest.advanceTimersByTime(500)
      expect(signal).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("reports a lone replaceState as replace", () => {
    jest.useFakeTimers()
    try {
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalNav = signal
      window.history.replaceState({}, "", "/replaced-only")
      jest.advanceTimersByTime(200)
      expect(signal).toHaveBeenCalledWith({
        url: "http://localhost/replaced-only",
        intent: "replace",
      })
    } finally {
      jest.useRealTimers()
    }
  })

  it("reports popstate as traverse so Back does not grow the renderer stack", () => {
    jest.useFakeTimers()
    try {
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalNav = signal
      window.history.replaceState({}, "", "/traversed")
      window.dispatchEvent(new PopStateEvent("popstate"))
      jest.advanceTimersByTime(200)
      expect(signal).toHaveBeenCalledWith({
        url: "http://localhost/traversed",
        intent: "traverse",
      })
    } finally {
      jest.useRealTimers()
    }
  })

  it("defaults an unknown intent to push", () => {
    jest.useFakeTimers()
    try {
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalNav = signal
      window.history.replaceState({}, "", "/unknown-intent")
      win().__cogniaOverlay.scheduleNavReport("nonsense")
      jest.advanceTimersByTime(200)
      expect(signal).toHaveBeenCalledWith({
        url: "http://localhost/unknown-intent",
        intent: "push",
      })
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("load-complete signal", () => {
  beforeEach(() => {
    document.body.innerHTML = ""
    delete (window as unknown as Record<string, unknown>).__cogniaLoadHookInstalled
    delete (window as unknown as Record<string, unknown>).__cogniaSignalLoaded
  })

  it("reports the page url once the document is already complete", () => {
    jest.useFakeTimers()
    try {
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalLoaded = signal
      // jsdom documents report readyState "complete" → immediate (deferred) fire.
      install()
      expect(signal).not.toHaveBeenCalled() // deferred a tick
      jest.advanceTimersByTime(1)
      expect(signal).toHaveBeenCalledWith({ url: window.location.href })
    } finally {
      jest.useRealTimers()
    }
  })

  it("waits for the window load event while the document is still loading", () => {
    jest.useFakeTimers()
    const readyState = Object.getOwnPropertyDescriptor(Document.prototype, "readyState")
    try {
      Object.defineProperty(document, "readyState", { value: "loading", configurable: true })
      const signal = jest.fn()
      ;(window as unknown as Record<string, unknown>).__cogniaSignalLoaded = signal
      install()
      jest.advanceTimersByTime(1)
      expect(signal).not.toHaveBeenCalled() // not loaded yet
      window.dispatchEvent(new Event("load"))
      jest.advanceTimersByTime(1)
      expect(signal).toHaveBeenCalledWith({ url: window.location.href })
    } finally {
      if (readyState) Object.defineProperty(document, "readyState", readyState)
      else delete (document as unknown as Record<string, unknown>).readyState
      jest.useRealTimers()
    }
  })

  it("installs the window load listener only once per document", () => {
    const addSpy = jest.spyOn(window, "addEventListener")
    try {
      Object.defineProperty(document, "readyState", { value: "loading", configurable: true })
      install()
      install() // second init-script run against the same window
      const loadListeners = addSpy.mock.calls.filter(([type]) => (type as string) === "load")
      expect(loadListeners).toHaveLength(1)
    } finally {
      addSpy.mockRestore()
      Object.defineProperty(document, "readyState", { value: "complete", configurable: true })
    }
  })
})

// --- Component-aware enrichment (React fiber) -------------------------------

type Fiber = {
  type: unknown
  memoizedProps?: Record<string, unknown>
  return: Fiber | null
}
type RichOverlay = {
  buildPayload: (el: Element) => Record<string, unknown>
  componentInfo: (
    el: Element
  ) => { name: string | null; stack: string | null; props: Record<string, string> | null } | null
  shallowProps: (props: unknown) => Record<string, string> | null
  readSourceHint: (el: Element) => { path: string; line: number; column?: number } | null
  showSelection: (el: Element, payload: unknown) => void
  clearSelection: () => void
  selectedElement: () => Element | null
}
const rich = () => install() as unknown as RichOverlay

/** Attach a fake React fiber to a DOM node the way React does (`__reactFiber$…`). */
function attachFiber(el: Element, fiber: Fiber) {
  ;(el as unknown as Record<string, unknown>)["__reactFiber$test"] = fiber
}

function fiberChain(el: Element) {
  const app: Fiber = { type: function App() {}, memoizedProps: {}, return: null }
  const form: Fiber = { type: function CheckoutForm() {}, memoizedProps: {}, return: app }
  const submit: Fiber = {
    type: function SubmitButton() {},
    memoizedProps: {
      variant: "primary",
      disabled: false,
      label: "提交订单",
      onClick: () => {},
      user: { id: 1 },
    },
    return: form,
  }
  const host: Fiber = { type: "button", memoizedProps: { className: "btn" }, return: submit }
  attachFiber(el, host)
}

describe("overlay.injected componentInfo", () => {
  it("walks the fiber tree for the owning component name, stack and shallow props", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    const btn = document.getElementById("go")!
    fiberChain(btn)
    const info = api.componentInfo(btn)!
    expect(info.name).toBe("SubmitButton")
    expect(info.stack).toBe("App > CheckoutForm > SubmitButton")
    // functions + React elements dropped; nested object flattened to a marker.
    expect(info.props).toEqual({
      variant: "primary",
      disabled: "false",
      label: "提交订单",
      user: "[Object]",
    })
  })

  it("resolves memo / forwardRef display names", () => {
    document.body.innerHTML = `<span id="x">x</span>`
    const api = rich()
    const el = document.getElementById("x")!
    const inner = { displayName: "Fancy" }
    attachFiber(el, { type: { $$typeof: Symbol.for("react.memo"), type: inner }, return: null })
    expect(api.componentInfo(el)!.name).toBe("Fancy")
  })

  it("returns null when the node has no fiber (non-React page)", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    expect(api.componentInfo(document.getElementById("go")!)).toBeNull()
  })
})

describe("overlay.injected shallowProps", () => {
  it("caps the number of keys and truncates long values", () => {
    const api = rich()
    const props: Record<string, unknown> = { long: "x".repeat(200) }
    for (let i = 0; i < 20; i++) props["k" + i] = i
    const out = api.shallowProps(props)!
    expect(Object.keys(out).length).toBeLessThanOrEqual(10)
    expect((out.long as string).length).toBeLessThanOrEqual(81) // 80 + ellipsis
  })

  it("drops children, functions and React elements", () => {
    const api = rich()
    const out = api.shallowProps({
      children: "ignored",
      onClick: () => {},
      node: { $$typeof: Symbol.for("react.element") },
      keep: 3,
    })
    expect(out).toEqual({ keep: "3" })
  })
})

describe("overlay.injected readSourceHint", () => {
  it("reads react-dev-inspector attributes off the node", () => {
    document.body.innerHTML = `<button id="go" data-inspector-relative-path="src/App.tsx" data-inspector-line="42" data-inspector-column="6">go</button>`
    const api = rich()
    expect(api.readSourceHint(document.getElementById("go")!)).toEqual({
      path: "src/App.tsx",
      line: 42,
      column: 6,
    })
  })

  it("falls back to a near ancestor and omits a missing column", () => {
    document.body.innerHTML = `<div data-inspector-relative-path="src/Card.tsx" data-inspector-line="7"><button id="go">go</button></div>`
    const api = rich()
    expect(api.readSourceHint(document.getElementById("go")!)).toEqual({
      path: "src/Card.tsx",
      line: 7,
    })
  })

  it("returns null when no inspector attributes are present", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    expect(api.readSourceHint(document.getElementById("go")!)).toBeNull()
  })
})

describe("overlay.injected buildPayload enrichment", () => {
  it("attaches component fields + framework when a fiber is present", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    const btn = document.getElementById("go")!
    fiberChain(btn)
    const payload = api.buildPayload(btn)
    expect(payload.componentName).toBe("SubmitButton")
    expect(payload.componentStack).toBe("App > CheckoutForm > SubmitButton")
    expect(payload.framework).toBe("react")
    expect(payload.props).toMatchObject({ variant: "primary" })
  })

  it("omits component fields on a non-React node", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    const payload = api.buildPayload(document.getElementById("go")!)
    expect(payload.componentName).toBeUndefined()
    expect(payload.framework).toBeUndefined()
  })
})

// --- In-page info panel ----------------------------------------------------

const PANEL = "#__cognia-info-panel"
const BOX = "#__cognia-select-box"

describe("overlay.injected info panel", () => {
  it("draws the selection box + basic panel on pick, and clears it", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    ;(window as unknown as { __cogniaSignal: () => void }).__cogniaSignal = () => {}
    const btn = document.getElementById("go")!
    fiberChain(btn)
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    btn.click()

    const panel = document.querySelector(PANEL)!
    expect(panel).toBeTruthy()
    expect(document.querySelector(BOX)).toBeTruthy()
    expect(panel.textContent).toContain("<SubmitButton>")
    // Basic view: no detail lines yet.
    expect(panel.textContent).not.toContain("selector:")

    ;(window as unknown as { __cogniaClearSelection: () => void }).__cogniaClearSelection()
    expect(document.querySelector(PANEL)).toBeNull()
    expect(document.querySelector(BOX)).toBeNull()
    expect(api.selectedElement()).toBeNull()
  })

  it("expands to detailed fields when the toggle is clicked", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    rich()
    ;(window as unknown as { __cogniaSignal: () => void }).__cogniaSignal = () => {}
    const btn = document.getElementById("go")!
    fiberChain(btn)
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    btn.click()

    const toggle = document.querySelector("[data-cognia-toggle]") as HTMLButtonElement
    toggle.click()
    const panel = document.querySelector(PANEL)!
    expect(panel.textContent).toContain("selector:")
    expect(panel.textContent).toContain("stack:")
    expect(panel.textContent).toContain("props:")
  })

  it("shows localized toggle labels once React pushes them", () => {
    document.body.innerHTML = `<button id="go">go</button>`
    const api = rich()
    api.showSelection(document.getElementById("go")!, {
      tagName: "button",
      selector: "#go",
      rect: { width: 10, height: 10 },
    })
    // Pre-label fallback is the bare chevron.
    expect(document.querySelector("[data-cognia-toggle]")!.textContent).toBe("▾")
    ;(window as unknown as { __cogniaSetPanelLabels: (j: string) => void }).__cogniaSetPanelLabels(
      JSON.stringify({ details: "详情", collapse: "收起" })
    )
    expect(document.querySelector("[data-cognia-toggle]")!.textContent).toContain("详情")
  })

  it("drops the overlay when the tracked element unmounts, on the next scroll", () => {
    const raf = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 0
      })
    try {
      document.body.innerHTML = `<button id="go">go</button>`
      const api = rich()
      api.showSelection(document.getElementById("go")!, {
        tagName: "button",
        selector: "#go",
        rect: { width: 10, height: 10 },
      })
      expect(document.querySelector(BOX)).toBeTruthy()
      // Element unmounts, then a scroll fires: the stale overlay is torn down.
      document.body.innerHTML = ""
      document.dispatchEvent(new Event("scroll", { bubbles: true }))
      expect(api.selectedElement()).toBeNull()
      expect(document.querySelector(BOX)).toBeNull()
    } finally {
      raf.mockRestore()
    }
  })

  it("never selects overlay chrome while picking", () => {
    document.body.innerHTML = `<div data-cognia-chrome="1"><button id="chrome-btn">x</button></div><button id="go">go</button>`
    rich()
    const received: unknown[] = []
    ;(window as unknown as { __cogniaSignal: (p: unknown) => void }).__cogniaSignal = (p) =>
      received.push(p)
    ;(window as unknown as { __cogniaSetSelectMode: (on: boolean) => void }).__cogniaSetSelectMode(
      true
    )
    // A click inside our own chrome is ignored…
    document.getElementById("chrome-btn")!.click()
    expect(received).toHaveLength(0)
    // …a real element still emits.
    document.getElementById("go")!.click()
    expect(received).toHaveLength(1)
  })
})

// ADR-0127 push channels: console / network batches and the DOM-changed marker
// travel over the same cancelled-navigation sentinel as selection / nav /
// loaded. Tests capture the sentinel URL through `window.__cogniaSignalPush`.
describe("push channels (ADR-0127)", () => {
  type PushApi = OverlayApi & {
    flushPush: (kind: "console" | "network") => void
    flushSnapshotDirty: () => void
    onDomMutations: (records: Array<{ target: Node }>) => void
    setPushEnabled: (json: string) => string
    pushSentinels: { console: string; network: string; snapshot: string }
  }
  const decode = (url: string, prefix: string) => {
    expect(url.startsWith(prefix)).toBe(true)
    return JSON.parse(decodeURIComponent(url.slice(prefix.length))) as Record<string, unknown>
  }
  let pushes: string[]

  beforeEach(() => {
    document.body.innerHTML = ""
    pushes = []
    ;(window as unknown as Record<string, unknown>).__cogniaSignalPush = (url: string) => {
      pushes.push(url)
    }
  })
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__cogniaSignalPush
    jest.useRealTimers()
  })

  it("pushes a batched console copy without emptying the drain buffer", () => {
    jest.useFakeTimers()
    const api = install() as PushApi
    console.warn("first")
    console.error("second")
    expect(pushes).toHaveLength(0)
    jest.advanceTimersByTime(250)
    jest.advanceTimersByTime(1)
    expect(pushes).toHaveLength(1)
    const payload = decode(pushes[0], api.pushSentinels.console)
    const entries = payload.entries as Array<{ level: string; text: string }>
    expect(entries.map((e) => [e.level, e.text])).toEqual([
      ["warn", "first"],
      ["error", "second"],
    ])
    // Pull-mode drain still returns everything (push is a copy).
    const drained = JSON.parse(
      (window as unknown as { __cogniaDrainConsole: () => string }).__cogniaDrainConsole()
    ) as Array<{ text: string }>
    expect(drained.map((e) => e.text)).toEqual(["first", "second"])
  })

  it("serializes sentinels one per macrotask so a burst never overwrites itself", () => {
    jest.useFakeTimers()
    const api = install() as PushApi
    // Console + network in the same window → two sentinels, spaced out.
    console.log("c")
    api.onDomMutations([{ target: document.body }])
    jest.advanceTimersByTime(250)
    jest.advanceTimersByTime(1)
    expect(pushes).toHaveLength(1)
    jest.advanceTimersByTime(300)
    expect(pushes.length).toBeGreaterThanOrEqual(2)
    expect(pushes.some((u) => u.startsWith(api.pushSentinels.snapshot))).toBe(true)
  })

  it("emits a DOM-changed marker with a monotonic seq and ignores the overlay's own nodes", () => {
    jest.useFakeTimers()
    const api = install() as PushApi
    const overlayNode = document.createElement("div")
    overlayNode.id = "__cognia-hover-box"
    document.body.appendChild(overlayNode)
    api.onDomMutations([{ target: overlayNode }])
    jest.advanceTimersByTime(600)
    expect(pushes).toHaveLength(0)
    api.onDomMutations([{ target: document.body }, { target: document.body }])
    api.onDomMutations([{ target: document.body }])
    jest.advanceTimersByTime(499)
    expect(pushes).toHaveLength(0)
    jest.advanceTimersByTime(2)
    expect(pushes).toHaveLength(1)
    const first = decode(pushes[0], api.pushSentinels.snapshot)
    expect(first).toMatchObject({ url: window.location.href, seq: 1, mutations: 3 })
    api.onDomMutations([{ target: document.body }])
    jest.advanceTimersByTime(600)
    const second = decode(pushes[1], api.pushSentinels.snapshot)
    expect(second).toMatchObject({ seq: 2, mutations: 1 })
  })

  it("caps a batch by count and honours per-channel disable", () => {
    jest.useFakeTimers()
    const api = install() as PushApi
    for (let i = 0; i < 30; i++) console.log(`line ${i}`)
    jest.advanceTimersByTime(260)
    const payload = decode(pushes[0], api.pushSentinels.console)
    expect((payload.entries as unknown[]).length).toBe(20)
    expect(api.setPushEnabled(JSON.stringify({ console: false }))).toBe(
      JSON.stringify({ console: false, network: true, snapshot: true })
    )
    console.log("silenced")
    jest.advanceTimersByTime(600)
    expect(pushes).toHaveLength(1)
    expect(api.setPushEnabled("not json")).toContain('"console":false')
  })

  it("delegates Chromium diagnostics without wrapping console or installing another mutation watcher", () => {
    const original = console.log
    const fetch = window.fetch
    const xhrOpen = XMLHttpRequest.prototype.open
    const xhrSend = XMLHttpRequest.prototype.send
    const observer = jest.spyOn(window, "MutationObserver")
    ;(window as unknown as Record<string, unknown>).__cogniaRuntimeDiagnostics = true
    try {
      const api = install() as PushApi
      expect(console.log).toBe(original)
      expect(window.fetch).toBe(fetch)
      expect(XMLHttpRequest.prototype.open).toBe(xhrOpen)
      expect(XMLHttpRequest.prototype.send).toBe(xhrSend)
      expect(observer).not.toHaveBeenCalled()
      expect(JSON.parse(api.setPushEnabled("{}"))).toEqual({
        console: false,
        network: false,
        snapshot: false,
      })
      expect(
        JSON.parse(
          (window as unknown as { __cogniaDrainConsole: () => string }).__cogniaDrainConsole()
        )
      ).toEqual([])
      expect(typeof (window as unknown as Record<string, unknown>).__cogniaSetSelectMode).toBe(
        "function"
      )
      expect(api.find("missing").matches).toBe(0)
    } finally {
      delete (window as unknown as Record<string, unknown>).__cogniaRuntimeDiagnostics
      observer.mockRestore()
    }
  })

  it("skips timer patching, window.open hijacking, and same-origin iframe duplication under runtimeDiagnostics", () => {
    delete (window as unknown as Record<string, unknown>).__cogniaNavPlumbingInstalled
    const origOpen = window.open
    const origSetTimeout = window.setTimeout
    const origRaf = window.requestAnimationFrame
    ;(window as unknown as Record<string, unknown>).__cogniaRuntimeDiagnostics = true
    try {
      const api = install() as unknown as {
        snapshot: (opts?: Record<string, unknown>) => {
          nodes: Array<{ name: string; frame?: boolean }>
        }
      }
      expect(window.open).toBe(origOpen)
      expect(window.setTimeout).toBe(origSetTimeout)
      expect(window.requestAnimationFrame).toBe(origRaf)

      document.body.innerHTML = `<button>Outer</button><iframe id="child"></iframe>`
      const iframe = document.getElementById("child") as HTMLIFrameElement
      const childDoc = document.implementation.createHTMLDocument("child")
      childDoc.body.innerHTML = `<button>Inner</button>`
      Object.defineProperty(iframe, "contentDocument", { value: childDoc, configurable: true })

      // Under runtimeDiagnostics, Chromium walks page.frames() itself so buildSnapshot skips same-origin iframes.
      const snap = api.snapshot()
      expect(snap.nodes.map((n) => n.name)).toEqual(["Outer"])
      expect(document.querySelector("button")?.getAttribute("data-cognia-ref")).toMatch(/^e\d+$/)
    } finally {
      delete (window as unknown as Record<string, unknown>).__cogniaRuntimeDiagnostics
    }
  })

  it("ignores data-cognia-ref attribute mutations and skips click pointer chrome when idle", () => {
    const api = install() as PushApi & {
      onDomMutations: (
        records: Array<{ type?: string; attributeName?: string; target: Node }>
      ) => void
      flushSnapshotDirty: () => void
    }
    const pushed: string[] = []
    ;(window as unknown as Record<string, unknown>).__cogniaSignalPush = (url: string) =>
      pushed.push(url)
    document.body.innerHTML = `<button id="btn">Click</button>`
    const btn = document.getElementById("btn")!
    api.onDomMutations([{ type: "attributes", attributeName: "data-cognia-ref", target: btn }])
    api.flushSnapshotDirty()
    expect(pushed).toEqual([])

    btn.click()
    expect(document.getElementById("__cognia-click-pointer")).toBeNull()
    delete (window as unknown as Record<string, unknown>).__cogniaSignalPush
  })
})

describe("__cogniaAdjust", () => {
  type AdjustResult = {
    ok: boolean
    error: string | null
    changes?: Array<{ property: string; before: string; after: string }>
    reverted?: boolean
  }
  const adjust = (action: string, input: unknown): AdjustResult =>
    JSON.parse(
      (window as unknown as { __cogniaAdjust: (a: string, json: string) => string }).__cogniaAdjust(
        action,
        JSON.stringify(input)
      )
    )

  it("previews the controlled properties and reverts them exactly", () => {
    document.body.innerHTML = `<h1 id="title" style="color: blue">Before</h1>`
    install()
    const title = document.getElementById("title")!

    const preview = adjust("preview", {
      previewId: "p1",
      selector: "#title",
      draft: { color: "red", text: "After", spacing: "4px" },
    })
    expect(preview.ok).toBe(true)
    expect(preview.changes?.map((change) => change.property)).toEqual(["spacing", "color", "text"])
    expect(title.style.color).toBe("red")
    expect(title.style.padding).toBe("4px")
    expect(title.textContent).toBe("After")

    expect(adjust("revert", { previewId: "p1" })).toMatchObject({ ok: true, reverted: true })
    expect(title.style.color).toBe("blue")
    expect(title.style.padding).toBe("")
    expect(title.textContent).toBe("Before")
    // Nothing left to undo.
    expect(adjust("revert", { previewId: "p1" })).toMatchObject({ ok: true, reverted: false })
  })

  it("replaces an earlier preview for the same id instead of stacking on it", () => {
    document.body.innerHTML = `<p id="copy">Original</p>`
    install()
    adjust("preview", { previewId: "p1", selector: "#copy", draft: { text: "First" } })
    const second = adjust("preview", {
      previewId: "p1",
      selector: "#copy",
      draft: { text: "Second" },
    })
    expect(second.changes?.[0]).toMatchObject({ before: "Original", after: "Second" })
    adjust("revert", { previewId: "p1" })
    expect(document.getElementById("copy")!.textContent).toBe("Original")
  })

  it("reports a missing element, a missing id and an unknown action as errors", () => {
    install()
    expect(adjust("preview", { previewId: "p1", selector: "#gone", draft: {} })).toMatchObject({
      ok: false,
      error: "selected element is no longer available",
    })
    expect(adjust("preview", { selector: "#gone" }).ok).toBe(false)
    expect(adjust("explode", { previewId: "p1" }).ok).toBe(false)
    expect(
      JSON.parse(
        (
          window as unknown as { __cogniaAdjust: (a: string, json: string) => string }
        ).__cogniaAdjust("preview", "{not json")
      ).ok
    ).toBe(false)
  })
})

describe("install before the document has a root element", () => {
  it("defers its stylesheet instead of aborting the whole install (Chromium init scripts)", () => {
    // A fresh document: no earlier install, no stylesheet from one.
    delete (window as unknown as Record<string, unknown>).__cogniaRecordInstalled
    document.getElementById("__cognia-credential-mask")?.remove()
    const root = document.documentElement
    document.removeChild(root)
    expect(document.documentElement).toBeNull()
    expect(() => install()).not.toThrow()
    // Everything after the stylesheet got installed too.
    expect(typeof (window as unknown as Record<string, unknown>).__cogniaSetSelectMode).toBe(
      "function"
    )
    document.appendChild(root)
    document.dispatchEvent(new Event("DOMContentLoaded"))
    expect(document.getElementById("__cognia-credential-mask")).not.toBeNull()
  })
})

describe("overlay.injected Phase 2 perception (depth, viewportOnly, SoM, actAt)", () => {
  it("reports landmark nesting depth and clips off-viewport nodes when viewportOnly is true", () => {
    document.body.innerHTML = `
      <main>
        <nav><button id="above">Above</button></nav>
        <section><button id="visible">Visible</button></section>
        <footer><button id="below">Below</button></footer>
      </main>
    `
    const above = document.getElementById("above")!
    const visible = document.getElementById("visible")!
    const below = document.getElementById("below")!
    Object.defineProperty(above, "getBoundingClientRect", {
      value: () => ({ left: 10, top: -120, right: 110, bottom: -80, width: 100, height: 40 }),
    })
    Object.defineProperty(visible, "getBoundingClientRect", {
      value: () => ({ left: 10, top: 80, right: 110, bottom: 120, width: 100, height: 40 }),
    })
    Object.defineProperty(below, "getBoundingClientRect", {
      value: () => ({
        left: 10,
        top: window.innerHeight + 200,
        right: 110,
        bottom: window.innerHeight + 240,
        width: 100,
        height: 40,
      }),
    })

    const api = install()
    const full = api.snapshot({}) as unknown as {
      nodes: Array<{ name: string; depth?: number }>
      clipped?: unknown
    }
    expect(full.nodes.map((n) => n.name)).toEqual(["Above", "Visible", "Below"])
    expect(full.nodes[0].depth).toBe(2)
    expect(full.nodes[1].depth).toBe(2)

    const clipped = api.snapshot({ viewportOnly: true }) as unknown as {
      nodes: Array<{ name: string }>
      clipped?: { above: number; below: number; total: number }
    }
    expect(clipped.nodes.map((n) => n.name)).toEqual(["Visible"])
    expect(clipped.clipped).toEqual({ above: 1, below: 1, total: 2 })
  })

  it("renders Set-of-Mark ref badges with custom opaque labels and cleans them up", () => {
    document.body.innerHTML = `<button id="go">Go</button><input type="password" id="pw" />`
    const go = document.getElementById("go")!
    Object.defineProperty(go, "getBoundingClientRect", {
      value: () => ({ left: 20, top: 30, right: 100, bottom: 60, width: 80, height: 30 }),
    })
    install()
    const win = window as unknown as {
      __cogniaSnapshot: (opts: string) => string
      __cogniaSetOfMark: (
        on: boolean,
        labels?: Record<string, string>
      ) => { ok: boolean; count: number; generation?: number }
    }
    const snap = JSON.parse(win.__cogniaSnapshot("{}"))
    const ref = snap.snapshot.nodes[0].ref
    const shown = win.__cogniaSetOfMark(true, { [ref]: "s1g1e1" })
    expect(shown).toMatchObject({ ok: true, count: 1 })
    const root = document.getElementById("__cognia_som_root")
    expect(root).not.toBeNull()
    expect(root?.getAttribute("data-cognia-chrome")).toBe("1")
    expect(root?.textContent).toContain("s1g1e1")

    const cleared = win.__cogniaSetOfMark(false)
    expect(cleared).toMatchObject({ ok: true, count: 0 })
    expect(document.getElementById("__cognia_som_root")).toBeNull()
  })

  it("dispatches coordinate actions via actAt and refuses secret fields", () => {
    document.body.innerHTML = `<button id="btn">Hit</button><input id="pw" type="password" />`
    const btn = document.getElementById("btn")!
    const pw = document.getElementById("pw")!
    let clicks = 0
    btn.addEventListener("click", () => {
      clicks += 1
    })
    const originalElementFromPoint = document.elementFromPoint
    document.elementFromPoint = (x: number, y: number) => {
      if (x === 50 && y === 50) return btn
      if (x === 90 && y === 90) return pw
      return null
    }
    try {
      install()
      const win = window as unknown as {
        __cogniaActAt: (x: number, y: number, action: string, argsJson: string) => string
      }
      const clicked = JSON.parse(win.__cogniaActAt(50, 50, "click", "{}"))
      expect(clicked.ok).toBe(true)
      expect(clicks).toBe(1)

      const refused = JSON.parse(win.__cogniaActAt(90, 90, "click", "{}"))
      expect(refused).toMatchObject({ ok: false, code: "browser_human_input_required" })
    } finally {
      document.elementFromPoint = originalElementFromPoint
    }
  })
})

const CORE = fs.readFileSync(path.join(__dirname, "automation-core.injected.js"), "utf8")

type PageWindow = {
  __cogniaAct: (ref: string, action: string, argsJson: string) => string
  __cogniaRefFor: (target: string) => string
  __cogniaAutomationCore?: unknown
}

const page = () => window as unknown as PageWindow
const refTo = (selector: string) => page().__cogniaRefFor(selector)
const act = (ref: string, action: string, args: Record<string, unknown> = {}) =>
  JSON.parse(page().__cogniaAct(ref, action, JSON.stringify(args))) as {
    ok: boolean
    error: string | null
  }

describe("refs of another document", () => {
  it("name nothing in this one", () => {
    const random = jest.spyOn(Math, "random").mockReturnValueOnce(0.25).mockReturnValueOnce(0.75)
    try {
      document.body.innerHTML = `<button id="first">First</button>`
      install()
      const old = refTo("#first")
      expect(old).toMatch(/^e\d+$/)

      document.body.innerHTML = `<button id="other">Different</button>`
      install()
      const other = document.querySelector("#other")!
      const clicked = jest.fn()
      other.addEventListener("click", clicked)
      expect(refTo("#other")).not.toBe(old)
      expect(act(old, "click")).toMatchObject({ ok: false, error: `unknown ref: ${old}` })
      expect(clicked).not.toHaveBeenCalled()
    } finally {
      random.mockRestore()
    }
  })
})

describe("finding a recorded element again", () => {
  const find = (target: Record<string, unknown>) => {
    const ref = page().__cogniaRefFor(JSON.stringify(target))
    return ref ? document.querySelector(`[data-cognia-ref="${ref}"]`)?.id : null
  }

  it("follows the name when the order changed", () => {
    document.body.innerHTML = `<ul><li><button id="b2">Second</button></li><li><button id="b1">First</button></li></ul>`
    install()
    const selector = "body > ul > li:nth-of-type(1) > button"
    expect(find({ selector, role: "button", name: "First" })).toBe("b1")
  })

  it("finds nothing once the element is gone, whatever stands in its place", () => {
    document.body.innerHTML = `<ul><li><button id="b2">Second</button></li></ul>`
    install()
    const selector = "body > ul > li > button"
    expect(find({ selector, role: "button", name: "First" })).toBeNull()
    expect(find({ selector, role: "link", name: "Second" })).toBeNull()
  })

  const rows = (...names: string[]) =>
    `<ul>${names.map((name) => `<li>${name} <button>Edit</button><button id="${name}">Delete</button></li>`).join("")}</ul>`
  const inFirstRow = {
    selector: "body > ul > li:nth-of-type(1) > button:nth-of-type(2)",
    role: "button",
    name: "Delete",
  }

  it("follows the row a button was in, not its place", () => {
    install()
    const target = { ...inFirstRow, row: "A Edit Delete" }
    document.body.innerHTML = rows("A", "B")
    expect(find(target)).toBe("A")
    document.body.innerHTML = rows("C", "B", "A")
    expect(find(target)).toBe("A")
  })

  it.each([
    ["is gone", ["B"]],
    ["reads differently now", ["A2", "B"]],
  ])("finds nothing when that row %s", (_case, names) => {
    document.body.innerHTML = rows(...names)
    install()
    expect(
      find({ ...inFirstRow, selector: "li > button:nth-of-type(2)", row: "A Edit Delete" })
    ).toBeNull()
    expect(find({ ...inFirstRow, row: "A Edit Delete" })).toBeNull()
  })

  it("goes by the place among rows that read the same, and does not choose otherwise", () => {
    document.body.innerHTML = `${rows("B")}${rows("A", "A")}`
    install()
    const target = { ...inFirstRow, row: "A Edit Delete" }
    expect(find({ ...target, selector: "ul:nth-of-type(2) > li:nth-of-type(1) > #A" })).toBe("A")
    expect(find({ ...target, selector: "#gone" })).toBeNull()
  })

  it("does not guess the row of a step that was recorded without one", () => {
    install()
    document.body.innerHTML = rows("A", "B")
    expect(find(inFirstRow)).toBeNull()
    document.body.innerHTML = rows("A")
    expect(find({ ...inFirstRow, selector: "#A" })).toBe("A")
  })

  it("finds a button nobody named by its row", () => {
    document.body.innerHTML = `<ul><li>B <button id="b"><svg></svg></button></li><li>A <button>Edit</button><button id="a"><svg></svg></button></li></ul>`
    install()
    const selector = "body > ul > li:nth-of-type(1) > button"
    expect(find({ selector, role: "button", name: null, row: "A Edit" })).toBe("a")
  })

  it("does not choose between two elements of the same name", () => {
    document.body.innerHTML = `<p id="gone"></p><button id="a">Delete</button><button id="b">Delete</button>`
    install()
    expect(find({ selector: "#gone > button", role: "button", name: "Delete" })).toBeNull()
    // The place still tells them apart.
    expect(find({ selector: "#b", role: "button", name: "Delete" })).toBe("b")
  })

  it("does not move to an element nobody can see", () => {
    document.body.innerHTML = `<div style="display:none"><button id="a">Save</button></div><button id="b">Save</button>`
    install()
    expect(find({ selector: "#gone", role: "button", name: "Save" })).toBe("b")
  })

  it("goes by the place alone when the element had no name", () => {
    document.body.innerHTML = `<div id="card"><p>3 minutes ago</p></div>`
    install()
    expect(find({ selector: "#card", role: null, name: null })).toBe("card")
    expect(find({ selector: "div", role: null, name: null })).toBe("card")
  })

  it("answers a malformed target with nothing", () => {
    install()
    expect(refTo("[")).toBe("")
    expect(refTo("{not json")).toBe("")
  })
})

describe.each([
  ["with the automation core", true],
  ["without it", false],
])("what a person could not do is refused, %s", (_name, withCore) => {
  const rect = { x: 0, y: 0, left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 }
  const originalRect = HTMLElement.prototype.getBoundingClientRect
  const originalHit = document.elementFromPoint

  beforeEach(() => {
    HTMLElement.prototype.getBoundingClientRect = () => rect as DOMRect
    document.body.innerHTML = `<button id="b">Go</button>`
    if (withCore) (0, eval)(CORE)
    install()
  })

  afterEach(() => {
    delete page().__cogniaAutomationCore
    HTMLElement.prototype.getBoundingClientRect = originalRect
    document.elementFromPoint = originalHit
  })

  const clicksOn = (el: Element) => {
    const clicked = jest.fn()
    el.addEventListener("click", clicked)
    return clicked
  }

  it.each([
    ["a disabled button", (b: HTMLElement) => b.setAttribute("disabled", ""), /disabled/],
    [
      "an aria-disabled one",
      (b: HTMLElement) => b.setAttribute("aria-disabled", "true"),
      /disabled/,
    ],
    ["one in a hidden parent", () => (document.body.style.display = "none"), /not visible/],
    ["one no longer on the page", (b: HTMLElement) => b.remove(), /no longer on the page/],
  ])("does not click %s", (_case, change, error) => {
    const button = document.querySelector<HTMLElement>("#b")!
    const clicked = clicksOn(button)
    const ref = refTo("#b")
    change(button)
    try {
      expect(act(ref, "click")).toMatchObject({ ok: false, error: expect.stringMatching(error) })
      expect(act(ref, "double_click").ok).toBe(false)
      expect(clicked).not.toHaveBeenCalled()
    } finally {
      document.body.removeAttribute("style")
    }
  })

  it("clicks what is ready", () => {
    const clicked = clicksOn(document.querySelector("#b")!)
    expect(act(refTo("#b"), "click")).toMatchObject({ ok: true })
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it("does not write into a read-only field or a checkbox", () => {
    document.body.innerHTML = `<input id="r" readonly value="kept" /><input id="c" type="checkbox" />`
    for (const selector of ["#r", "#c"]) {
      expect(act(refTo(selector), "fill", { text: "new" })).toMatchObject({
        ok: false,
        error: "The element does not take text.",
      })
    }
    expect(document.querySelector<HTMLInputElement>("#r")!.value).toBe("kept")
  })

  if (withCore) {
    it("does not click through what covers the element", () => {
      document.body.innerHTML = `<button id="b">Go</button><div id="veil"></div>`
      const clicked = clicksOn(document.querySelector("#b")!)
      document.elementFromPoint = () => document.querySelector("#veil")
      expect(act(refTo("#b"), "click")).toMatchObject({
        ok: false,
        error: "Another element covers this one.",
      })
      expect(clicked).not.toHaveBeenCalled()
    })

    it("still operates a checkbox covered by its own label", () => {
      document.body.innerHTML = `<input id="c" type="checkbox" /><label id="l" for="c">On</label>`
      document.elementFromPoint = () => document.querySelector("#l")
      expect(act(refTo("#c"), "click")).toMatchObject({ ok: true })
      expect(document.querySelector<HTMLInputElement>("#c")!.checked).toBe(true)
    })
  }
})

describe("typing, filling and choosing", () => {
  const field = () => document.querySelector<HTMLInputElement>("#f")!

  it("types at the caret and fills the whole field", () => {
    document.body.innerHTML = `<input id="f" value="prefix" />`
    install()
    field().focus()
    field().setSelectionRange(6, 6)
    expect(act(refTo("#f"), "type", { text: "-end" })).toMatchObject({ ok: true })
    expect(field().value).toBe("prefix-end")
    act(refTo("#f"), "type", { text: "!" })
    expect(field().value).toBe("prefix-end!")
    act(refTo("#f"), "fill", { text: "new" })
    expect(field().value).toBe("new")
  })

  it("types over the selection, and at the end of a field that has no caret", () => {
    document.body.innerHTML = `<input id="f" value="one two" />`
    install()
    field().focus()
    field().setSelectionRange(0, 3)
    act(refTo("#f"), "type", { text: "1" })
    expect(field().value).toBe("1 two")

    document.body.innerHTML = `<input id="f" type="number" value="1" />`
    act(refTo("#f"), "type", { text: "2" })
    expect(field().value).toBe("12")
  })

  it("chooses an option by value or label and leaves the list alone otherwise", () => {
    document.body.innerHTML = `<select id="s"><option value="a">Alpha</option><option value="b">Beta</option><option value="c" disabled>Gamma</option></select>`
    install()
    const list = document.querySelector<HTMLSelectElement>("#s")!
    const changed = jest.fn()
    list.addEventListener("change", changed)

    expect(act(refTo("#s"), "select", { value: "b" })).toMatchObject({ ok: true })
    expect(list.value).toBe("b")
    expect(act(refTo("#s"), "select", { value: "Alpha" })).toMatchObject({ ok: true })
    expect(list.value).toBe("a")
    expect(changed).toHaveBeenCalledTimes(2)

    for (const args of [{ value: "zzz" }, { value: "c" }, {}]) {
      expect(act(refTo("#s"), "select", args).ok).toBe(false)
      expect(list.value).toBe("a")
    }
    expect(changed).toHaveBeenCalledTimes(2)
  })
})

describe("Enter and Space do what they do for a person", () => {
  const submitted = () => {
    const submits = jest.fn((event: Event) => event.preventDefault())
    document.querySelector("form")!.addEventListener("submit", submits)
    return submits
  }

  it.each([
    ["with a submit button", `<form><input id="f" /><button>Send</button></form>`, 1],
    ["with one field and no button", `<form><input id="f" /></form>`, 1],
    ["with two fields and no button", `<form><input id="f" /><input /></form>`, 0],
    ["with a disabled button", `<form><input id="f" /><button disabled>Send</button></form>`, 0],
  ])("Enter submits a form %s", (_name, html, times) => {
    document.body.innerHTML = html
    install()
    const submits = submitted()
    expect(act(refTo("#f"), "key", { key: "Enter" })).toMatchObject({ ok: true })
    expect(submits).toHaveBeenCalledTimes(times)
  })

  it("leaves the key to a page that handles it", () => {
    document.body.innerHTML = `<form><input id="f" /><button>Send</button></form>`
    install()
    const submits = submitted()
    document.querySelector("#f")!.addEventListener("keydown", (event) => event.preventDefault())
    act(refTo("#f"), "key", { key: "Enter" })
    expect(submits).not.toHaveBeenCalled()
  })

  it.each(["fill", "type"])("does not take a %s without a text for an empty one", (action) => {
    document.body.innerHTML = `<input id="f" value="kept" />`
    install()
    expect(act(refTo("#f"), action, {})).toMatchObject({ ok: false })
    expect(document.querySelector("input")!.value).toBe("kept")
    act(refTo("#f"), "fill", { text: "" })
    expect(document.querySelector("input")!.value).toBe("")
  })

  it("does not press a button that was hidden after the snapshot", () => {
    document.body.innerHTML = `<div id="panel"><button id="b" type="button">Go</button></div>`
    install()
    const clicked = jest.fn()
    const button = document.querySelector<HTMLButtonElement>("#b")!
    button.addEventListener("click", clicked)
    const ref = refTo("#b")
    document.querySelector<HTMLElement>("#panel")!.style.display = "none"
    expect(act(ref, "key", { key: "Enter" })).toMatchObject({
      ok: false,
      error: "The element is not visible.",
    })
    expect(clicked).not.toHaveBeenCalled()
  })

  it("presses a button once and breaks a line in a text area", () => {
    document.body.innerHTML = `<button id="b" type="button">Go</button><textarea id="t">ab</textarea>`
    install()
    const clicked = jest.fn()
    document.querySelector("#b")!.addEventListener("click", clicked)
    act(refTo("#b"), "key", { key: "Enter" })
    expect(clicked).toHaveBeenCalledTimes(1)
    act(refTo("#b"), "key", { key: "Space" })
    expect(clicked).toHaveBeenCalledTimes(2)

    const area = document.querySelector<HTMLTextAreaElement>("#t")!
    area.focus()
    area.setSelectionRange(1, 1)
    act(refTo("#t"), "key", { key: "Enter" })
    expect(area.value).toBe("a\nb")
  })
})

it("scrolls one box by a recorded distance", () => {
  document.body.innerHTML = `<div id="box"></div>`
  install()
  const box = document.querySelector("#box")!
  box.scrollTop = 100
  expect(act(refTo("#box"), "scroll_by", { direction: "down", amount: 80 })).toMatchObject({
    ok: true,
  })
  expect(box.scrollTop).toBe(180)
  act(refTo("#box"), "scroll_by", { direction: "up", amount: 30 })
  expect(box.scrollTop).toBe(150)
  act(refTo("#box"), "scroll_by", { direction: "right", amount: 20 })
  expect(box.scrollLeft).toBe(20)
})
