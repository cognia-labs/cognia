/**
 * Deliberately neither jsdom nor `fake-indexeddb/auto`. Every database and
 * browser touchpoint here is mocked, so both would only buy a much larger
 * module graph to transform on every run.
 */
const routeEngine = jest.fn((_url: string, _ctx?: unknown): unknown => {
  throw new Error("Remote browser is not enabled or healthy")
})
jest.mock("@/lib/browser/agent-engine", () => ({
  routeEngine: (url: string, ctx?: unknown) => routeEngine(url, ctx),
}))

const hasEmbedOwner = jest.fn(() => false)
jest.mock("@/lib/browser/client", () => ({
  browserClient: { hasEmbedOwner: () => hasEmbedOwner() },
}))

const isBrowserDomainAuthorized = jest.fn((_url: string, _workspaceId?: string) => true)
const primeBrowserDomainGrants = jest.fn(async () => [] as string[])
jest.mock("@/lib/browser/domain-authorization", () => ({
  isBrowserDomainAuthorized: (url: string, w: string) => isBrowserDomainAuthorized(url, w),
  primeBrowserDomainGrants: () => primeBrowserDomainGrants(),
}))

const call = jest.fn(async (_c: string, _a?: unknown): Promise<unknown> => null)
jest.mock("@/lib/tauri", () => ({ transport: { call: (c: string, a?: unknown) => call(c, a) } }))

// The instance the broker keeps IS the engine it drives, so the double has to
// carry the methods rather than merely record that one was constructed.
const remoteEngineInstances: Array<ReturnType<typeof makeEngine>> = []
jest.mock("@/lib/browser/remote-chromium-engine", () => ({
  RemoteChromiumEngine: function RemoteChromiumEngineDouble(
    this: Record<string, unknown>,
    id: string
  ) {
    const engine = makeEngine()
    remoteEngineInstances.push(engine)
    Object.assign(this, engine, { browserSessionId: id })
  } as unknown as new (id: string) => unknown,
}))

const replayFlow = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, steps: [] }))
jest.mock("@/lib/browser/recording/replayer", () => ({
  replayFlow: (...a: unknown[]) => replayFlow(...a),
}))

const getRecording = jest.fn(async (_id: string): Promise<unknown> => undefined)
jest.mock("@/lib/db/browser-recordings", () => ({ getRecording: (id: string) => getRecording(id) }))

jest.mock("@/lib/db/browser-profiles", () => ({ listBrowserDomainGrants: async () => [] }))
jest.mock("@/lib/db/browser-sites", () => ({
  listBrowserSites: async () => [],
  getBrowserSite: async () => undefined,
  findProjectBrowserSite: async () => undefined,
}))
jest.mock("@/lib/browser/site-session", () => ({}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: jest.fn(async () => ({ verified: true, marks: [] })),
  assertPersonalSink: jest.fn(async () => undefined),
}))

/** Where the doubles report they landed. Set per test when it matters. */
let defaultLandedUrl = "https://example.com/"

function makeEngine() {
  return {
    navigate: jest.fn(async () => undefined),
    waitForLoad: jest.fn(async () => ({ ok: true, timedOut: false })),
    getPage: jest.fn(async () => ({ url: defaultLandedUrl, title: "Example" })),
    snapshot: jest.fn(
      async (): Promise<{
        generation: number
        url: string
        title: string
        nodes: Array<Record<string, unknown>>
        truncated?: boolean
      }> => ({ generation: 1, url: "https://example.com/", title: "Example", nodes: [] })
    ),
    act: jest.fn(
      async (
        _ref?: string,
        _action?: string,
        _args?: unknown
      ): Promise<{
        ok: boolean
        error: string | null
        generation: number
        code?: string
        dialogPending?: boolean
        dialog?: { type: string; message: string }
      }> => ({
        ok: true,
        error: null,
        generation: 2,
      })
    ),
    pressKey: jest.fn(async () => ({ ok: true, error: null, generation: 2 })),
    scroll: jest.fn(async () => ({ ok: true, error: null, generation: 2 })),
    waitForText: jest.fn(async () => ({ ok: true, timedOut: false })),
    waitForSelector: jest.fn(async () => ({ ok: true, timedOut: false })),
    waitForNetworkIdle: jest.fn(async () => ({ ok: true, timedOut: false })),
    screenshot: jest.fn(async () => ({ bytes: "AAAA", width: 800, height: 600 })),
    readConsole: jest.fn(async () => []),
    readNetwork: jest.fn(async () => []),
    resolveRecordedTarget: jest.fn(async () => "e1"),
  }
}

import "."
import { getExecutor } from "../registry"
import { __resetBrowserEnginePrimingForTesting } from "./engine"
import { __resetRunBrowserSessionsForTesting } from "./session-registry"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

let runCounter = 0

const log = jest.fn()

/** An engine on the open pane, where every step of these tests runs. */
function paneEngine() {
  const engine = makeEngine()
  hasEmbedOwner.mockReturnValue(true)
  routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
  return engine
}

async function output(kind: string, params: Record<string, unknown>) {
  return (await run(kind, params)).output as Record<string, unknown>
}

function run(kind: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const executor = getExecutor(kind as never, 1)!
  return executor.execute({
    params,
    workflowId: "wf1",
    runId: `run${++runCounter}`,
    stepId: "s1",
    projectId: "proj1",
    signal: new AbortController().signal,
    credentialRefs: {},
    resolveSecret: async () => undefined,
    log,
    ...extra,
  } as unknown as StepExecutionContext)
}

/** The engine the broker minted for the most recent run. */
function lastRemoteEngine() {
  return remoteEngineInstances[remoteEngineInstances.length - 1]
}

beforeEach(() => {
  jest.clearAllMocks()
  remoteEngineInstances.length = 0
  __resetBrowserEnginePrimingForTesting()
  __resetRunBrowserSessionsForTesting()
  defaultLandedUrl = "https://example.com/"
  hasEmbedOwner.mockReturnValue(false)
  isBrowserDomainAuthorized.mockReturnValue(true)
  routeEngine.mockImplementation(() => {
    throw new Error("Remote browser is not enabled or healthy")
  })
  call.mockImplementation(async (command: string) => {
    if (command === "browser_runtime_status")
      return { compiled: true, healthy: true, enabled: true }
    if (command === "browser_capability") return { capabilities: ["browser"] }
    if (command === "browser_session_ensure") return { id: "bs1" }
    return null
  })
})

describe("registration", () => {
  it.each([
    "action.browser.open",
    "action.browser.snapshot",
    "action.browser.readPage",
    "action.browser.act",
    "action.browser.fillForm",
    "action.browser.waitFor",
    "action.browser.screenshot",
    "action.browser.diagnostics",
    "action.browser.replayFlow",
  ])("registers %s", (kind) => {
    expect(getExecutor(kind as never, 1)).toBeDefined()
  })

  it("registers no evaluate node", () => {
    // Arbitrary JS on a public page in a run with nobody watching is the
    // computer-use surface with its gate removed.
    expect(getExecutor("action.browser.evaluate" as never, 1)).toBeUndefined()
  })

  it.each(["action.browser.act", "action.browser.fillForm", "action.browser.replayFlow"])(
    "%s does not retry, because a retry re-clicks a real page",
    (kind) => {
      expect(getExecutor(kind as never, 1)!.retryable).toBe(false)
    }
  )
})

describe("domain authorization", () => {
  it("refuses an ungranted public URL and never touches an engine", async () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    await expect(run("action.browser.open", { url: "https://evil.test/x" })).rejects.toThrow(
      /evil\.test is not an authorized browsing domain/
    )
    expect(routeEngine).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it("never falls back to the local pane the way routeEngine would", async () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    hasEmbedOwner.mockReturnValue(true)
    await expect(run("action.browser.open", { url: "https://evil.test/x" })).rejects.toThrow(
      /never prompts and never falls back/
    )
  })

  it("allows loopback without a grant", async () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    // The default double lands on example.com, which the landed-url re-check
    // would then refuse. Land on the loopback origin the node was pointed at.
    defaultLandedUrl = "http://localhost:3000/"
    await run("action.browser.open", { url: "http://localhost:3000/" })
    expect(call).toHaveBeenCalledWith("browser_session_ensure", expect.anything())
  })

  it("primes the Dexie grant snapshot before routing, once per run", async () => {
    await run("action.browser.open", { url: "http://localhost:3000/" })
    expect(primeBrowserDomainGrants).toHaveBeenCalledTimes(1)
  })
})

describe("engine selection", () => {
  it("reuses the pane only when it genuinely holds the owner lease", async () => {
    const paneEngine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine: paneEngine, backend: "embedded", tier: "trusted" })

    const out = (await run("action.browser.open", { url: "http://localhost:3000/" }))
      .output as Record<string, unknown>
    expect(out.backend).toBe("embedded")
    expect(paneEngine.navigate).toHaveBeenCalledWith("http://localhost:3000/")
    // No remote session minted when the pane is right there.
    expect(call).not.toHaveBeenCalledWith("browser_session_ensure", expect.anything())
  })

  it("does not borrow the pane's engine when the lease is gone", async () => {
    const paneEngine = makeEngine()
    hasEmbedOwner.mockReturnValue(false)
    routeEngine.mockReturnValue({ engine: paneEngine, backend: "embedded", tier: "trusted" })

    await run("action.browser.open", { url: "http://localhost:3000/" })
    expect(paneEngine.navigate).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledWith("browser_session_ensure", expect.anything())
    expect(lastRemoteEngine().navigate).toHaveBeenCalledWith("http://localhost:3000/")
  })

  it("never takes over the page bound to a conversation", async () => {
    // ADR-0085 binds one BrowserSession to one parent chat session. A
    // background run stealing it is the same defect as stealing focus.
    const paneRemote = makeEngine()
    routeEngine.mockReturnValue({
      engine: paneRemote,
      backend: "remote-chromium",
      tier: "public",
    })
    await run("action.browser.open", { url: "https://example.com/" })
    expect(paneRemote.navigate).not.toHaveBeenCalled()
    expect(lastRemoteEngine().navigate).toHaveBeenCalledWith("https://example.com/")
    expect(call.mock.calls.find((c) => c[0] === "browser_session_ensure")?.[1]).toMatchObject({
      chatSessionId: expect.stringContaining("workflow:"),
    })
  })

  it("explains an uncompiled runtime instead of a bare error code", async () => {
    call.mockImplementation(async (command: string) =>
      command === "browser_runtime_status" ? { compiled: false } : null
    )
    await expect(run("action.browser.open", { url: "http://localhost/" })).rejects.toThrow(
      /this build has no remote browser runtime/
    )
  })

  it("explains a runtime switched off for the workspace", async () => {
    call.mockImplementation(async (command: string) => {
      if (command === "browser_runtime_status") return { compiled: true, healthy: true }
      if (command === "browser_capability") return { capabilities: [] }
      return null
    })
    await expect(run("action.browser.open", { url: "http://localhost/" })).rejects.toThrow(
      /remote browser is switched off for this workspace/
    )
  })
})

describe("action.browser.open", () => {
  it("re-checks authorization on the landed url, not the requested one", async () => {
    // A redirect off the granted domain must fail rather than licensing
    // whatever the page became.
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "public" })
    engine.getPage.mockResolvedValue({ url: "https://elsewhere.test/", title: "Elsewhere" })
    isBrowserDomainAuthorized.mockImplementation(
      (url: string, w?: string) => w === "proj1" && url.includes("example.com")
    )

    await expect(run("action.browser.open", { url: "https://example.com/" })).rejects.toThrow(
      /elsewhere\.test is not an authorized browsing domain/
    )
    expect(engine.navigate).toHaveBeenCalled()
  })

  it("reports a redirect that stayed inside the grant", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "public" })
    engine.getPage.mockResolvedValue({ url: "https://example.com/landed", title: "Landed" })
    const out = (await run("action.browser.open", { url: "https://example.com/" }))
      .output as Record<string, unknown>
    expect(out).toMatchObject({ url: "https://example.com/landed", redirected: true })
  })

  it("fails when the page did not load, and may be tried again", async () => {
    const engine = paneEngine()
    engine.waitForLoad.mockResolvedValue({ ok: false, timedOut: true })
    const error = await run("action.browser.open", {
      url: "https://example.com/next",
      timeoutMs: 200,
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ message: expect.stringContaining("did not finish loading") })
    expect((error as { retryable?: boolean }).retryable).toBeUndefined()
    expect(engine.waitForLoad).toHaveBeenCalledWith({ timeoutMs: 200 })
  })

  it("requires a url", async () => {
    await expect(run("action.browser.open", {})).rejects.toThrow(/requires 'url'/)
  })
})

describe("action.browser.snapshot", () => {
  it("caps the node list and says the tree was bigger", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    engine.snapshot.mockResolvedValue({
      generation: 3,
      url: "https://example.com/",
      title: "T",
      nodes: Array.from({ length: 500 }, (_, i) => ({ ref: `r${i}`, name: `n${i}`, value: null })),
    })
    const out = (await run("action.browser.snapshot", { maxNodes: 10 })).output as Record<
      string,
      unknown
    >
    expect(out).toMatchObject({ nodeCount: 10, totalNodeCount: 500, truncated: true })
  })

  it("passes on that the engine had already cut the tree", async () => {
    const engine = paneEngine()
    engine.snapshot.mockResolvedValue({
      generation: 1,
      url: "https://example.com/",
      title: "T",
      nodes: [{ ref: "r1", name: "苹果", value: null }],
      truncated: true,
    })
    expect(await output("action.browser.snapshot", {})).toMatchObject({ truncated: true })
    expect(await output("action.browser.readPage", {})).toMatchObject({ truncated: true })
  })

  it("measures the text in bytes, not in characters", async () => {
    const engine = paneEngine()
    engine.snapshot.mockResolvedValue({
      generation: 1,
      url: "https://example.com/",
      title: "T",
      nodes: [{ ref: "r1", name: "苹果", value: null }],
    })
    expect(await output("action.browser.readPage", {})).toMatchObject({
      text: "苹果",
      byteLength: 6,
      truncated: false,
    })
  })
})

describe("action.browser.act", () => {
  it("routes a key chord through pressKey and a scroll through scroll", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })

    await run("action.browser.act", { action: "key", value: "Enter" })
    expect(engine.pressKey).toHaveBeenCalledWith("Enter", undefined)

    await run("action.browser.act", { action: "scroll", direction: "down", amount: 3 })
    expect(engine.scroll).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "down", amount: 3 })
    )
  })

  it("maps fill/type values to args.text and select values to args.value", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })

    await run("action.browser.act", { action: "fill", ref: "r1", value: "hello" })
    expect(engine.act).toHaveBeenLastCalledWith("r1", "fill", { text: "hello" })

    await run("action.browser.act", { action: "type", ref: "r2", value: "world" })
    expect(engine.act).toHaveBeenLastCalledWith("r2", "type", { text: "world" })

    await run("action.browser.act", { action: "select", ref: "r3", value: "opt-2" })
    expect(engine.act).toHaveBeenLastCalledWith("r3", "select", { value: "opt-2" })
  })

  it("fails on what the page did not take, with the engine's code", async () => {
    const engine = paneEngine()
    engine.act.mockResolvedValue({ ok: false, error: "unknown ref", generation: 3 })
    await expect(run("action.browser.act", { action: "click", ref: "gone" })).rejects.toMatchObject(
      {
        message: "action.browser.act: click failed: unknown ref",
        code: "browser_action_failed",
        retryable: false,
      }
    )
    engine.act.mockResolvedValue({
      ok: false,
      error: "refused",
      generation: 3,
      code: "outbound_refused",
    })
    await expect(run("action.browser.act", { action: "click", ref: "r1" })).rejects.toMatchObject({
      code: "outbound_refused",
    })
  })

  it("does not take an open question for an action that is done", async () => {
    const engine = paneEngine()
    engine.act.mockResolvedValue({
      ok: true,
      error: null,
      generation: 3,
      dialogPending: true,
      dialog: { type: "confirm", message: "Delete it?" },
    })
    await expect(run("action.browser.act", { action: "click", ref: "r1" })).rejects.toMatchObject({
      message: expect.stringContaining("waiting for an answer: Delete it?"),
      code: "browser_action_unconfirmed",
      retryable: false,
    })
  })

  it("sends nothing once the step is stopped", async () => {
    const engine = paneEngine()
    const controller = new AbortController()
    engine.getPage.mockImplementation(async () => {
      controller.abort(new Error("stopped"))
      return { url: "https://example.com/", title: "Example" }
    })
    await expect(
      run("action.browser.act", { action: "click", ref: "r1" }, { signal: controller.signal })
    ).rejects.toThrow("stopped")
    expect(engine.act).not.toHaveBeenCalled()
  })

  it("clears a field only when told to", async () => {
    const engine = paneEngine()
    for (const action of ["fill", "type", "select"])
      await expect(run("action.browser.act", { action, ref: "r1" })).rejects.toThrow(
        `'${action}' requires 'value'`
      )
    expect(engine.act).not.toHaveBeenCalled()
    await run("action.browser.act", { action: "fill", ref: "r1", value: "" })
    expect(engine.act).toHaveBeenCalledWith("r1", "fill", { text: "" })
  })

  it("requires a ref for an element action, and rejects an unknown action", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    await expect(run("action.browser.act", { action: "click" })).rejects.toThrow(/requires 'ref'/)
    await expect(run("action.browser.act", { action: "teleport" })).rejects.toThrow(
      /'action' must be one of/
    )
  })
})

describe("action.browser.fillForm", () => {
  it("fails loudly on a key nobody entered", async () => {
    // Typing an empty string into a password box looks like it worked.
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    await expect(
      run(
        "action.browser.fillForm",
        { fields: [{ ref: "r1", credentialRef: "missing" }] },
        { resolveSecret: async () => undefined }
      )
    ).rejects.toThrow(/has no key \(missing\)/)
    expect(engine.act).not.toHaveBeenCalled()
  })

  it("types the key bound to the slot, as a person's secret, and never the literal", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    const resolveSecret = jest.fn(async () => "s3cret")
    await run(
      "action.browser.fillForm",
      { fields: [{ ref: "r1", value: "placeholder", credentialRef: "pw" }] },
      { credentialRefs: { pw: "wfcred_x" }, resolveSecret }
    )
    expect(resolveSecret).toHaveBeenCalledWith("wfcred_x", "https://example.com/")
    expect(engine.act).toHaveBeenCalledWith("r1", "fill", {
      text: "s3cret",
      humanProvidedSecret: true,
    })
  })

  it("does not mark a literal as a person's secret", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    await run("action.browser.fillForm", { fields: [{ ref: "r1", value: "me" }] })
    expect(engine.act).toHaveBeenCalledWith("r1", "fill", { text: "me" })
  })

  it("asks for each key with the page that is open when it is typed", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    engine.act.mockImplementationOnce(async () => {
      defaultLandedUrl = "https://evil.example/"
      return { ok: true, error: null, generation: 2 }
    })
    const resolveSecret = jest.fn(async (_ref: string, url: string) => {
      if (url !== "https://example.com/") throw new Error("another site")
      return "s3cret"
    })
    await expect(
      run(
        "action.browser.fillForm",
        {
          fields: [
            { ref: "r1", value: "me" },
            { ref: "r2", credentialRef: "pw" },
          ],
        },
        { credentialRefs: { pw: "wfcred_x" }, resolveSecret }
      )
    ).rejects.toThrow("another site")
    expect(engine.act).toHaveBeenCalledTimes(1)
  })

  const fields = [
    { ref: "a", value: "1" },
    { ref: "b", value: "2" },
    { ref: "c", value: "3" },
  ]

  it("fails where a field is not taken, and says which ones are filled", async () => {
    const engine = paneEngine()
    engine.act
      .mockResolvedValueOnce({ ok: true, error: null, generation: 1 })
      .mockResolvedValueOnce({ ok: false, error: "no such element", generation: 1 })
    await expect(run("action.browser.fillForm", { fields })).rejects.toMatchObject({
      message: "action.browser.fillForm: field 2 (b) failed: no such element",
      retryable: false,
    })
    expect(engine.act).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith("warn", "Filled 1 of 3 fields.", {
      completed: ["a"],
      failedIndex: 1,
      failedRef: "b",
    })
  })

  it("fills no further field once the step is stopped", async () => {
    const engine = paneEngine()
    const controller = new AbortController()
    engine.act.mockImplementationOnce(async () => {
      controller.abort(new Error("stopped"))
      return { ok: true, error: null, generation: 1 }
    })
    await expect(
      run("action.browser.fillForm", { fields }, { signal: controller.signal })
    ).rejects.toThrow("stopped")
    expect(engine.act).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      "warn",
      "Filled 1 of 3 fields.",
      expect.objectContaining({ completed: ["a"] })
    )
  })

  it("leaves the form alone when any field has no value", async () => {
    const engine = paneEngine()
    for (const broken of [{ ref: "b" }, { ref: "b", value: null }, { value: "2" }])
      await expect(
        run("action.browser.fillForm", { fields: [fields[0], broken] })
      ).rejects.toMatchObject({ retryable: false })
    expect(engine.act).not.toHaveBeenCalled()

    await run("action.browser.fillForm", {
      fields: [
        { ref: "a", value: "" },
        { ref: "b", value: 7 },
      ],
    })
    expect(engine.act.mock.calls.map(([ref, , args]) => [ref, args])).toEqual([
      ["a", { text: "" }],
      ["b", { text: "7" }],
    ])
  })
})

describe("action.browser.waitFor", () => {
  it("takes exactly one condition", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    await expect(run("action.browser.waitFor", {})).rejects.toThrow(/exactly one of/)
    await expect(run("action.browser.waitFor", { text: "hi", selector: ".x" })).rejects.toThrow(
      /exactly one of/
    )
  })

  it("fails on a timeout unless the author opted out", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    engine.waitForText.mockResolvedValue({ ok: false, timedOut: true })
    await expect(run("action.browser.waitFor", { text: "later" })).rejects.toThrow(
      /was not met within the timeout/
    )
    const out = (await run("action.browser.waitFor", { text: "later", failOnTimeout: false }))
      .output as Record<string, unknown>
    expect(out).toMatchObject({ met: false })
  })
})

describe("action.browser.screenshot", () => {
  it("reports the size but withholds the bytes by default", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    // Four Base64 characters are three bytes.
    const out = (await run("action.browser.screenshot", {})).output as Record<string, unknown>
    expect(out).toMatchObject({ byteLength: 3, width: 800, height: 600 })
    expect(out.imageBase64).toBeUndefined()

    const withImage = (await run("action.browser.screenshot", { includeImage: true }))
      .output as Record<string, unknown>
    expect(withImage.imageBase64).toBe("AAAA")
  })

  it("requires a ref for an element scope", async () => {
    const engine = makeEngine()
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine, backend: "embedded", tier: "trusted" })
    await expect(run("action.browser.screenshot", { scope: "element" })).rejects.toThrow(
      /element scope requires 'ref'/
    )
  })
})

describe("action.browser.diagnostics", () => {
  it("tells nothing found from not asked for and not readable", async () => {
    const engine = paneEngine()
    expect(await output("action.browser.diagnostics", { include: "console" })).toMatchObject({
      console: [],
      consoleCount: 0,
      consoleError: null,
      network: null,
      networkCount: null,
      networkError: null,
    })
    expect(engine.readNetwork).not.toHaveBeenCalled()

    engine.readNetwork.mockRejectedValue(new Error("not available"))
    expect(await output("action.browser.diagnostics", {})).toMatchObject({
      consoleCount: 0,
      network: null,
      networkCount: null,
      networkError: "not available",
    })
    await expect(run("action.browser.diagnostics", { include: "network" })).rejects.toThrow(
      /nothing could be read\. not available/
    )
  })

  it("keeps the last errors", async () => {
    const engine = paneEngine()
    engine.readConsole.mockResolvedValue([
      { level: "error", text: "first" },
      { level: "log", text: "fine" },
      { level: "error", text: "last" },
    ] as never)
    expect(
      await output("action.browser.diagnostics", { errorsOnly: true, limit: 1 })
    ).toMatchObject({ console: [{ text: "last" }], consoleCount: 1 })
  })
})

describe("action.browser.replayFlow", () => {
  it("checks the base origin and every navigate step against current grants", async () => {
    // A recording is a script someone saved earlier, and the grants may have
    // narrowed since.
    getRecording.mockResolvedValue({
      id: "rec1",
      name: "Login",
      baseUrl: "https://example.com/",
      steps: [{ act: "navigate", url: "https://elsewhere.test/" }],
      createdAt: 1,
      updatedAt: 1,
    })
    isBrowserDomainAuthorized.mockImplementation(
      (url: string, w?: string) => w === "proj1" && url.includes("example.com")
    )
    await expect(run("action.browser.replayFlow", { recordingId: "rec1" })).rejects.toThrow(
      /elsewhere\.test is not an authorized browsing domain/
    )
    expect(replayFlow).not.toHaveBeenCalled()
  })

  it("hands a recorded secret field its key only for the page it is on", async () => {
    getRecording.mockResolvedValue({
      id: "rec1",
      name: "Login",
      baseUrl: "https://example.com/",
      steps: [],
      createdAt: 1,
      updatedAt: 1,
    })
    hasEmbedOwner.mockReturnValue(true)
    routeEngine.mockReturnValue({ engine: makeEngine(), backend: "embedded", tier: "trusted" })
    const resolveSecret = jest.fn(async () => "s3cret")
    await run(
      "action.browser.replayFlow",
      { recordingId: "rec1" },
      { credentialRefs: { PASSWORD: "wfcred_x" }, resolveSecret }
    )
    expect(resolveSecret).not.toHaveBeenCalled()
    const { secretFor } = replayFlow.mock.calls[0]![2] as {
      secretFor: (key: string, url: string) => Promise<string>
    }
    await expect(secretFor("PASSWORD", "https://example.com/login")).resolves.toBe("s3cret")
    expect(resolveSecret).toHaveBeenCalledWith("wfcred_x", "https://example.com/login")
    await expect(secretFor("PIN", "https://example.com/login")).rejects.toThrow("no key (PIN)")
  })

  it.each([
    ["failed", "element gone", "browser_action_failed"],
    ["waiting", "the page is waiting for an answer", "browser_action_unconfirmed"],
    ["sent", "the page did not settle", "browser_action_unconfirmed"],
  ])("fails at a step that is %s, and names it", async (state, error, code) => {
    getRecording.mockResolvedValue({
      id: "rec1",
      name: "Login",
      baseUrl: "http://localhost:3000/",
      steps: [
        { act: "navigate", at: 0, url: "http://localhost:3000/" },
        { act: "press_key", at: 1, key: "Enter" },
        { act: "press_key", at: 2, key: "Tab" },
      ],
      createdAt: 1,
      updatedAt: 1,
    })
    paneEngine()
    replayFlow.mockResolvedValue({
      ok: false,
      steps: [
        { index: 0, step: { act: "navigate" }, state: "done", ok: true, error: null },
        { index: 1, step: { act: "press_key" }, state, ok: false, error },
      ],
    })
    await expect(run("action.browser.replayFlow", { recordingId: "rec1" })).rejects.toMatchObject({
      message: `action.browser.replayFlow: step 2 of 3 (press_key): ${error}`,
      code,
      retryable: false,
    })
    expect(log).toHaveBeenCalledWith("warn", "Replayed 1 of 3 steps.", {
      failedStepIndex: 1,
      act: "press_key",
      state,
    })
  })

  describe("on a shared Host, which does not find recorded elements", () => {
    const record = (steps: unknown[]) =>
      getRecording.mockResolvedValue({
        id: "rec1",
        name: "Login",
        baseUrl: "http://localhost:3000/",
        steps: [{ act: "navigate", at: 0, url: "http://localhost:3000/" }, ...steps],
        createdAt: 1,
        updatedAt: 1,
      })
    beforeEach(() => {
      call.mockImplementation(async (command: string) => {
        if (command === "browser_runtime_status") return { compiled: true, healthy: true }
        if (command === "browser_capability")
          return { capabilities: ["browser"], operations: ["browser_session_ensure"] }
        if (command === "browser_session_ensure") return { id: "bs1" }
        return null
      })
      replayFlow.mockResolvedValue({ ok: true, steps: [] })
    })

    it("says so before anything is replayed", async () => {
      record([{ act: "click", at: 1, target: { selector: "#go", role: "button", name: "Go" } }])
      await expect(run("action.browser.replayFlow", { recordingId: "rec1" })).rejects.toThrow(
        /cannot find recorded elements, so nothing was replayed/
      )
      expect(replayFlow).not.toHaveBeenCalled()
    })

    it("still replays a recording that names no element", async () => {
      record([{ act: "press_key", at: 1, key: "Enter" }])
      await expect(
        output("action.browser.replayFlow", { recordingId: "rec1" })
      ).resolves.toMatchObject({ ok: true })
      expect(replayFlow).toHaveBeenCalledTimes(1)
    })
  })

  it("refuses a recording that is not there", async () => {
    getRecording.mockResolvedValue(undefined)
    await expect(run("action.browser.replayFlow", { recordingId: "gone" })).rejects.toThrow(
      /no recording gone/
    )
  })
})
