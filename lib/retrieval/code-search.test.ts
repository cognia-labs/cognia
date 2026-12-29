jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@/lib/ai/agent/execution/sidecar-feature-client", () => ({
  defaultClient: { requestResult: jest.fn() },
}))

import { defaultClient } from "@/lib/ai/agent/execution/sidecar-feature-client"
import { isTauri } from "@/lib/platform/detect"
import {
  CODE_SEARCH_FAILED,
  NO_CODE_INDEX_HERE,
  searchCodeIndex,
  setCodeSearchBackend,
  type CodeSearchResult,
} from "./code-search"

const request = { cwd: "/repo", sandbox: null, query: "format", limit: 20 }
const ok: CodeSearchResult = {
  status: "ok",
  root: "/repo",
  hits: [],
  generation: "g",
  coverage: {
    building: false,
    unchecked: false,
    stale: [],
    files: { indexed: 1, pending: 0, skipped: 0, incomplete: 0 },
    failure: null,
  },
  notes: [],
}

afterEach(() => {
  setCodeSearchBackend(undefined)
  jest.mocked(isTauri).mockReturnValue(false)
  jest.mocked(defaultClient.requestResult).mockReset()
})

describe("searchCodeIndex", () => {
  it("uses the backend the host installed", async () => {
    const backend = jest.fn(async () => ok)
    setCodeSearchBackend(backend)
    await expect(searchCodeIndex(request)).resolves.toEqual(ok)
    expect(backend).toHaveBeenCalledWith(request, undefined)
    expect(defaultClient.requestResult).not.toHaveBeenCalled()
  })

  it("asks the sidecar on the desktop", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    jest.mocked(defaultClient.requestResult).mockResolvedValue(ok)
    const signal = new AbortController().signal
    await expect(searchCodeIndex(request, signal)).resolves.toEqual(ok)
    expect(defaultClient.requestResult).toHaveBeenCalledWith(
      { operation: "code-graph-search", credentials: {}, codeGraphSearch: request },
      signal
    )
  })

  it("is unavailable where the app has no code index", async () => {
    await expect(searchCodeIndex(request)).resolves.toEqual({
      status: "unavailable",
      reason: NO_CODE_INDEX_HERE,
    })
  })

  it("turns a failing or malformed backend into an unavailable answer", async () => {
    setCodeSearchBackend(async () => {
      throw new Error("sidecar is not running")
    })
    // The fault's own text stays out of the answer the model sees.
    await expect(searchCodeIndex(request)).resolves.toEqual({
      status: "unavailable",
      reason: CODE_SEARCH_FAILED,
    })
    setCodeSearchBackend(async () => ({ status: "ok" }) as never)
    await expect(searchCodeIndex(request)).resolves.toEqual({
      status: "unavailable",
      reason: "malformed code search answer",
    })
  })

  it("passes an unavailable answer through", async () => {
    const unavailable = { status: "unavailable", reason: "no SQLite binding" } as const
    setCodeSearchBackend(async () => unavailable)
    await expect(searchCodeIndex(request)).resolves.toEqual(unavailable)
  })

  it("still throws when the caller aborted", async () => {
    const controller = new AbortController()
    setCodeSearchBackend(async () => {
      controller.abort()
      throw new DOMException("aborted", "AbortError")
    })
    await expect(searchCodeIndex(request, controller.signal)).rejects.toThrow("aborted")
    await expect(searchCodeIndex(request, controller.signal)).rejects.toBeDefined()
  })
})
