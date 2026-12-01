// Only `detectPlatform` is faked: `transport-instance.ts` loads this same
// module for `isTauri` / `isCapacitor` at import time, and a bare factory would
// leave those undefined and kill the whole suite before a test runs.
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "tauri"),
}))
jest.mock("@/lib/platform/web-companion", () => ({
  ...jest.requireActual("@/lib/platform/web-companion"),
  hasWebCompanionTarget: jest.fn(() => false),
}))

import { transport } from "@/lib/tauri"
import { grantedWorkspaceRoot } from "./granted-workspace"
import {
  __resetRoutingForTests,
  setActiveRemoteEndpoint,
  setActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"
import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import {
  __resetWorkspaceSearchCache,
  isWorkspaceSearchReachable,
  searchWorkspace,
} from "./workspace-search"

beforeEach(() => {
  __resetRoutingForTests()
  __resetWorkspaceSearchCache()
  jest.restoreAllMocks()
})

describe("searchWorkspace", () => {
  it("returns mapped entries", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([
      {
        rel_path: "src/page.tsx",
        absolute_path: "/repo/src/page.tsx",
        is_dir: false,
        size: 1024,
        mtime_ms: 1_700_000_000_000,
      },
    ])
    const result = await searchWorkspace("/repo", "page", 10)
    expect(result).toEqual([
      {
        relPath: "src/page.tsx",
        absolutePath: "/repo/src/page.tsx",
        isDir: false,
        size: 1024,
        mtimeMs: 1_700_000_000_000,
      },
    ])
    expect(callSpy).toHaveBeenCalledWith("fs_search_workspace", {
      root: "/repo",
      query: "page",
      limit: 10,
    })
  })

  it("caches consecutive identical calls", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValue([])
    await searchWorkspace("/repo", "x", 5)
    await searchWorkspace("/repo", "X", 5) // case-insensitive cache key
    expect(callSpy).toHaveBeenCalledTimes(1)
  })

  it("does not cache different queries", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValue([])
    await searchWorkspace("/repo", "a", 5)
    await searchWorkspace("/repo", "b", 5)
    expect(callSpy).toHaveBeenCalledTimes(2)
  })

  it("propagates errors from the transport", async () => {
    jest.spyOn(transport, "call").mockRejectedValueOnce(new Error("root is not a directory"))
    await expect(searchWorkspace("/bogus", "", 5)).rejects.toThrow("root is not a directory")
  })

  it("isolates cached entries per active Host and invalidates on Host switch", async () => {
    const callSpy = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce([
        { rel_path: "local.ts", absolute_path: "/workspace/local.ts", is_dir: false, size: 1 },
      ])
      .mockResolvedValueOnce([
        {
          rel_path: "remote-a.ts",
          absolute_path: "/workspace/remote-a.ts",
          is_dir: false,
          size: 2,
        },
      ])
      .mockResolvedValueOnce([
        {
          rel_path: "remote-b.ts",
          absolute_path: "/workspace/remote-b.ts",
          is_dir: false,
          size: 3,
        },
      ])

    const localRes = await searchWorkspace("/workspace", "ts", 10)
    expect(localRes.map((e) => e.relPath)).toEqual(["local.ts"])

    const remoteA = { call: jest.fn(), subscribe: () => () => {} } as unknown as Transport
    setActiveRemoteEndpoint({
      remoteHost: { id: "host-a", label: "Host A" },
      baseUrl: "https://host-a.example",
      deviceId: "dev-1",
      devicePrivateKeyJwk: {},
      deviceKeyThumbprint: "tp",
      serverVersion: "1.0.0",
    })
    setActiveRemoteTransport(remoteA)

    const remoteARes = await searchWorkspace("/workspace", "ts", 10)
    expect(remoteARes.map((e) => e.relPath)).toEqual(["remote-a.ts"])

    const remoteB = { call: jest.fn(), subscribe: () => () => {} } as unknown as Transport
    setActiveRemoteEndpoint({
      remoteHost: { id: "host-b", label: "Host B" },
      baseUrl: "https://host-b.example",
      deviceId: "dev-1",
      devicePrivateKeyJwk: {},
      deviceKeyThumbprint: "tp",
      serverVersion: "1.0.0",
    })
    setActiveRemoteTransport(remoteB)

    const remoteBRes = await searchWorkspace("/workspace", "ts", 10)
    expect(remoteBRes.map((e) => e.relPath)).toEqual(["remote-b.ts"])
    expect(callSpy).toHaveBeenCalledTimes(3)
  })
})

describe("searchWorkspace on a granted workspace (ADR-0245)", () => {
  it("names the workspace by id, never by root", async () => {
    const callSpy = jest.spyOn(transport, "call").mockResolvedValueOnce([])
    await searchWorkspace(grantedWorkspaceRoot("ws-a"), "page", 10)
    expect(callSpy).toHaveBeenCalledWith("fs_search_workspace", {
      workspaceId: "ws-a",
      query: "page",
      limit: 10,
    })
  })
})

describe("isWorkspaceSearchReachable", () => {
  // A paired phone or browser runs `fs_search_workspace` over the companion
  // bridge — it is in `protocol/companion-commands.json` and advertised as the
  // `workspace.files` host feature. Only a plain browser with no pairing is out.
  it("is true on the desktop", () => {
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    expect(isWorkspaceSearchReachable()).toBe(true)
  })

  it("is true on mobile, which talks the companion protocol", () => {
    jest.mocked(detectPlatform).mockReturnValue("mobile")
    expect(isWorkspaceSearchReachable()).toBe(true)
  })

  it("is true in a browser that has a companion target", () => {
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(hasWebCompanionTarget).mockReturnValue(true)
    expect(isWorkspaceSearchReachable()).toBe(true)
  })

  it("is false only in a plain browser with no pairing", () => {
    // There the call rejects with `WebStubTransport`'s internal message, which
    // the composer used to render verbatim inside the file picker.
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(hasWebCompanionTarget).mockReturnValue(false)
    expect(isWorkspaceSearchReachable()).toBe(false)
  })
})
