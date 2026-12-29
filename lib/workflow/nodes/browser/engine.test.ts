/**
 * The broker's own decisions, separate from the nodes that use it.
 */
const routeEngine = jest.fn((_u: string, _c?: unknown): unknown => {
  throw new Error("Remote browser is not enabled or healthy")
})
jest.mock("@/lib/browser/agent-engine", () => ({
  routeEngine: (u: string, c?: unknown) => routeEngine(u, c),
}))

const hasEmbedOwner = jest.fn(() => false)
jest.mock("@/lib/browser/client", () => ({
  browserClient: { hasEmbedOwner: () => hasEmbedOwner() },
}))

const isBrowserDomainAuthorized = jest.fn((_u: string, _workspaceId?: string) => true)
const primeBrowserDomainGrants = jest.fn(async () => [] as string[])
jest.mock("@/lib/browser/domain-authorization", () => ({
  isBrowserDomainAuthorized: (u: string, w: string) => isBrowserDomainAuthorized(u, w),
  primeBrowserDomainGrants: () => primeBrowserDomainGrants(),
}))

const call = jest.fn(async (_c: string, _a?: unknown): Promise<unknown> => null)
jest.mock("@/lib/tauri", () => ({ transport: { call: (c: string, a?: unknown) => call(c, a) } }))

jest.mock("@/lib/browser/remote-chromium-engine", () => ({
  RemoteChromiumEngine: function Double(this: Record<string, unknown>, id: string) {
    this.browserSessionId = id
    this.resolveRecordedTarget = async () => "e1"
  } as unknown as new (id: string) => unknown,
}))

const listBrowserDomainGrants = jest.fn(async (_w: string): Promise<unknown[]> => [
  { domain: "example.com" },
])
jest.mock("@/lib/db/browser-profiles", () => ({
  listBrowserDomainGrants: (w: string) => listBrowserDomainGrants(w),
}))

const ownedPageEngineMock = jest.fn((owner: string) => ({
  backend: "local-chromium",
  owner,
}))
const releaseOwnerMock = jest.fn(async () => undefined)
jest.mock("@/lib/browser/shared-local-browser", () => ({
  ownedPageEngine: (owner: string) => ownedPageEngineMock(owner),
  releaseOwner: () => releaseOwnerMock(),
}))

jest.mock("@/lib/browser/submission-gate", () => {
  const actual = jest.requireActual("@/lib/browser/submission-gate")
  return { ...actual, gateBrowserEngine: jest.fn(actual.gateBrowserEngine) }
})

import {
  __resetBrowserEnginePrimingForTesting,
  assertBrowserUrlAllowed,
  resolveRunBrowserEngine,
} from "./engine"
import {
  __resetRunBrowserSessionsForTesting,
  closeRunBrowserSessions,
  getRunBrowserSession,
} from "./session-registry"
import { gateBrowserEngine } from "@/lib/browser/submission-gate"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

function ctx(runId = "run1"): StepExecutionContext {
  return { runId, projectId: "proj1" } as unknown as StepExecutionContext
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetBrowserEnginePrimingForTesting()
  __resetRunBrowserSessionsForTesting()
  hasEmbedOwner.mockReturnValue(false)
  isBrowserDomainAuthorized.mockReturnValue(true)
  routeEngine.mockImplementation(() => {
    throw new Error("Remote browser is not enabled or healthy")
  })
  call.mockImplementation(async (command: string) => {
    if (command === "browser_runtime_status") return { compiled: true, healthy: true }
    if (command === "browser_capability") return { capabilities: ["browser"] }
    if (command === "browser_session_ensure") return { id: "bs1" }
    return null
  })
})

describe("assertBrowserUrlAllowed", () => {
  it("checks only the run workspace even when another workspace grants a site", () => {
    isBrowserDomainAuthorized.mockImplementation((_u, w) => w === "other")
    expect(() => assertBrowserUrlAllowed("https://a.test", "k", "proj1")).toThrow()
    expect(() => assertBrowserUrlAllowed("file://localhost/a", "k", "proj1")).toThrow()
  })

  it("lets loopback through without consulting the grants", () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    expect(assertBrowserUrlAllowed("http://localhost:3000/x", "k")).toBe("trusted")
    expect(isBrowserDomainAuthorized).not.toHaveBeenCalled()
  })

  it("names the host and the way out for an ungranted public url", () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    expect(() => assertBrowserUrlAllowed("https://evil.test/a?b=1", "k")).toThrow(
      /evil\.test is not an authorized browsing domain/
    )
  })

  it("shows a malformed url verbatim rather than a parse error", () => {
    isBrowserDomainAuthorized.mockReturnValue(false)
    expect(() => assertBrowserUrlAllowed("://nonsense", "k")).toThrow(/:\/\/nonsense/)
  })
})

describe("resolveRunBrowserEngine", () => {
  it("primes the grant snapshot once per run", async () => {
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    expect(primeBrowserDomainGrants).toHaveBeenCalledTimes(1)

    await resolveRunBrowserEngine(ctx("run2"), "http://localhost/", "k")
    expect(primeBrowserDomainGrants).toHaveBeenCalledTimes(2)
  })

  it("uses the same default workspace as preflight without a project", async () => {
    await resolveRunBrowserEngine({ ...ctx(), projectId: undefined }, "http://localhost/", "k")
    expect(call).toHaveBeenCalledWith("browser_runtime_status", { workspaceId: "default" })
    expect(call).toHaveBeenCalledWith(
      "browser_session_ensure",
      expect.objectContaining({ workspaceId: "default" })
    )
  })

  it("reuses the run's session instead of minting a second one", async () => {
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    call.mockClear()
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    expect(call).not.toHaveBeenCalled()
    expect(getRunBrowserSession("run1")).toBeDefined()
  })

  it("namespaces the session by run, so it cannot collide with a conversation's", async () => {
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    const args = call.mock.calls.find((c) => c[0] === "browser_session_ensure")?.[1] as Record<
      string,
      unknown
    >
    expect(args.chatSessionId).toBe("workflow:run1")
    expect(args.workspaceId).toBe("proj1")
    expect(args.domainGrants).toEqual(["example.com"])
  })

  it("survives a grant lookup that fails, rather than failing the step", async () => {
    listBrowserDomainGrants.mockRejectedValue(new Error("db gone"))
    await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
    const args = call.mock.calls.find((c) => c[0] === "browser_session_ensure")?.[1] as Record<
      string,
      unknown
    >
    expect(args.domainGrants).toEqual([])
  })

  it("hands each step its run's engine, behind a gate that asks with the step's signal", async () => {
    const run = { kind: "workflow", workflowId: "wf1", runId: "run1" }
    for (const { signal } of [new AbortController(), new AbortController()]) {
      const step = { ...ctx(), workflowId: "wf1", signal }
      const { engine } = await resolveRunBrowserEngine(step, "http://localhost/", "k")
      const raw = getRunBrowserSession("run1")!.engine
      expect(engine).not.toBe(raw)
      expect(gateBrowserEngine).toHaveBeenLastCalledWith(raw, run, { signal })
      expect((engine as unknown as Record<string, unknown>).browserSessionId).toBe(
        (raw as unknown as Record<string, unknown>).browserSessionId
      )
    }
    expect(call.mock.calls.filter(([name]) => name === "browser_session_ensure")).toHaveLength(1)
  })

  describe("a step that needs recorded elements", () => {
    const needs = { recordedTargets: true }
    const offer = (operations?: string[]) =>
      call.mockImplementation(async (command: string) => {
        if (command === "browser_runtime_status") return { compiled: true, healthy: true }
        if (command === "browser_capability") return { capabilities: ["browser"], operations }
        if (command === "browser_session_ensure") return { id: "bs1" }
        return null
      })
    const refused =
      /k: the browser this run uses cannot find recorded elements, so nothing was replayed/

    it("stops before a page opens on a Host that does not offer them", async () => {
      offer(["browser_session_ensure", "browser_click"])
      await expect(
        resolveRunBrowserEngine(ctx(), "http://localhost/", "k", needs)
      ).rejects.toMatchObject({ message: expect.stringMatching(refused), retryable: false })
      expect(call).not.toHaveBeenCalledWith("browser_session_ensure", expect.anything())
      expect(getRunBrowserSession("run1")).toBeUndefined()
    })

    it("stops on a session an earlier step opened there, which other steps keep", async () => {
      offer(["browser_session_ensure", "browser_click"])
      await resolveRunBrowserEngine(ctx(), "http://localhost/", "k")
      await expect(resolveRunBrowserEngine(ctx(), "http://localhost/", "k", needs)).rejects.toThrow(
        refused
      )
      await expect(resolveRunBrowserEngine(ctx(), "http://localhost/", "k")).resolves.toBeDefined()
    })

    it.each([[["browser_recording_ref"]], [undefined]])(
      "goes on where the Host offers them or does not say (%p)",
      async (operations) => {
        offer(operations)
        const { backend } = await resolveRunBrowserEngine(ctx(), "http://localhost/", "k", needs)
        expect(backend).toBe("remote-chromium")
        await expect(
          resolveRunBrowserEngine(ctx(), "http://localhost/", "k", needs)
        ).resolves.toBeDefined()
      }
    )

    it("stops on an engine that cannot find them", async () => {
      routeEngine.mockReturnValue({ engine: {}, backend: "embedded", tier: "trusted" })
      hasEmbedOwner.mockReturnValue(true)
      await expect(resolveRunBrowserEngine(ctx(), "http://localhost/", "k", needs)).rejects.toThrow(
        refused
      )
    })
  })

  it("denies rather than permits when priming the grants fails", async () => {
    // An empty snapshot means nothing is authorized, which is the safe
    // direction for a run with nobody watching.
    primeBrowserDomainGrants.mockRejectedValue(new Error("db gone"))
    isBrowserDomainAuthorized.mockReturnValue(false)
    await expect(resolveRunBrowserEngine(ctx(), "https://example.com/", "k")).rejects.toThrow(
      /not an authorized browsing domain/
    )
  })

  it("uses an isolated workflow owner in local-chromium and clears priming on close", async () => {
    routeEngine.mockReturnValue({
      engine: {},
      backend: "local-chromium",
      tier: "public",
    })
    const first = await resolveRunBrowserEngine(ctx("run-local"), "https://example.com/", "k")
    expect(first.backend).toBe("local-chromium")
    expect(ownedPageEngineMock).toHaveBeenCalledWith("workflow:run-local")
    expect(call).not.toHaveBeenCalled()
    const second = await resolveRunBrowserEngine(ctx("run-local"), "https://example.com/", "k")
    expect(second.backend).toBe("local-chromium")
    expect(ownedPageEngineMock).toHaveBeenCalledTimes(1)
    await closeRunBrowserSessions("run-local")
    expect(releaseOwnerMock).toHaveBeenCalledTimes(1)
    await resolveRunBrowserEngine(ctx("run-local"), "https://example.com/", "k")
    expect(primeBrowserDomainGrants).toHaveBeenCalledTimes(2)
  })
})
