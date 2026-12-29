jest.mock("@/lib/retrieval/code-search", () => ({ setCodeSearchBackend: jest.fn() }))
jest.mock("./bootstrap", () => ({
  resolveSidecarScript: () => {
    throw new Error("missing Node sidecar")
  },
}))

import { setCodeSearchBackend, type CodeSearchResult } from "@/lib/retrieval/code-search"
import path from "node:path"
import {
  codeIndexEntry,
  inProcessCodeSearch,
  installCodeSearchBackend,
} from "./code-search-backend"

const ok: CodeSearchResult = { status: "ok", root: "/repo", hits: [], generation: "g", pending: 0 }

describe("in-process code search", () => {
  it("resolves the Node sidecar installation before loading its database and workers", async () => {
    await expect(inProcessCodeSearch()({ cwd: "/repo", query: "x" })).rejects.toThrow(
      "missing Node sidecar"
    )
  })

  it("loads the staged index of a packaged sidecar, and the source where there is none", () => {
    const sidecar = path.join("/opt", "cognia", "sidecar")
    const staged = path.join(sidecar, "code-index", "index.mjs")
    expect(codeIndexEntry(sidecar, (file) => file === staged)).toBe(staged)
    expect(codeIndexEntry(sidecar, () => false)).toBe(
      path.join(sidecar, "src", "services", "code-graph", "index.ts")
    )
  })

  it("searches the Code Graph index with the session's directory and sandbox", async () => {
    const searchCode = jest.fn(async () => ok)
    const backend = inProcessCodeSearch(async () => ({ searchCode }))
    const sandbox = {
      launcher: "bwrap",
      writableRoots: ["/repo"],
      readableRoots: [],
      network: false,
    }
    await expect(backend({ cwd: "/repo/src", query: "format", limit: 9, sandbox })).resolves.toBe(
      ok
    )
    expect(searchCode).toHaveBeenCalledWith({
      cwd: "/repo/src",
      query: "format",
      limit: 9,
      sandbox,
    })
    await backend({ cwd: "/repo", query: "x" })
    expect(searchCode).toHaveBeenLastCalledWith({ cwd: "/repo", query: "x", sandbox: null })
  })

  it("does not load the index for an aborted call", async () => {
    const load = jest.fn()
    const controller = new AbortController()
    controller.abort()
    await expect(
      inProcessCodeSearch(load)({ cwd: "/repo", query: "x" }, controller.signal)
    ).rejects.toBeDefined()
    expect(load).not.toHaveBeenCalled()
  })

  it("installs itself as the process's code search backend", () => {
    const backend = jest.fn()
    installCodeSearchBackend(backend)
    expect(setCodeSearchBackend).toHaveBeenCalledWith(backend)
    installCodeSearchBackend()
    expect(jest.mocked(setCodeSearchBackend).mock.calls[1]![0]).toEqual(expect.any(Function))
  })
})
