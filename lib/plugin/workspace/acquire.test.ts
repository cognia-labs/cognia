import * as workspaceFs from "@/lib/files/workspace-fs"
import * as platform from "@/lib/platform/detect"
jest.mock("@/lib/platform/detect", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/platform/detect"),
}))
jest.mock("@/lib/files/workspace-fs", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/files/workspace-fs"),
}))
jest.mock("@/lib/git/commands", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/git/commands"),
  gitCheckoutBranch: jest.fn(),
}))
import { gitCheckoutBranch } from "@/lib/git/commands"
import {
  WorkspaceAcquireError,
  defaultAcquireDeps,
  forgetWorkspaceCheckouts,
  acquireWorkspace,
  cacheIsReusable,
  isInsideOpenRoot,
  releaseWorkspace,
  type AcquireDeps,
} from "./acquire"

afterEach(() => forgetWorkspaceCheckouts(""))

function deps(overrides: Partial<AcquireDeps> = {}): AcquireDeps {
  return {
    openRoots: () => ["/home/u/project"],
    repoCacheDir: async (segments) => `/plugins/demo/data/repos/${segments.join("/")}`,
    removeRepoCache: async () => true,
    clone: (async (_url: string, destination: string) => destination) as AcquireDeps["clone"],
    // Default to "not a repository" so the handle shape stays exact; the
    // headRef tests below opt in.
    headOf: async () => null,
    checkoutRef: async () => {},
    ...overrides,
  }
}

describe("isInsideOpenRoot", () => {
  it("accepts the root itself and anything under it", () => {
    expect(isInsideOpenRoot("/home/u/project", ["/home/u/project"])).toBe(true)
    expect(isInsideOpenRoot("/home/u/project/src", ["/home/u/project"])).toBe(true)
  })

  it("does not treat a sibling with a shared prefix as inside", () => {
    // The bug a naive startsWith would ship: /home/u/project-two is not in
    // /home/u/project.
    expect(isInsideOpenRoot("/home/u/project-two", ["/home/u/project"])).toBe(false)
  })

  it("ignores a trailing separator on either side", () => {
    expect(isInsideOpenRoot("/home/u/project/", ["/home/u/project"])).toBe(true)
    expect(isInsideOpenRoot("/home/u/project/src", ["/home/u/project/"])).toBe(true)
  })

  it("is false when nothing is open", () => {
    expect(isInsideOpenRoot("/home/u/project", [])).toBe(false)
  })
})

describe("cacheIsReusable", () => {
  const origin = [{ name: "origin", url: "https://github.com/o/r.git" }]

  it("is false for an empty cache directory", () => {
    expect(cacheIsReusable(null, origin, "https://github.com/o/r.git")).toBe(false)
  })

  it("is true when a populated cache points at the same remote", () => {
    expect(cacheIsReusable("abc123", origin, "https://github.com/o/r.git")).toBe(true)
  })

  it("is false when the cache holds a different repository", () => {
    // Cloning over it would fail on a non-empty directory, which is why the
    // caller clears it instead.
    expect(cacheIsReusable("abc123", origin, "https://github.com/other/repo.git")).toBe(false)
  })

  it("rejects a cache with an extra remote even when origin matches", () => {
    expect(
      cacheIsReusable(
        "abc123",
        [...origin, { name: "extra", url: "https://enterprise.example/o/r.git" }],
        "https://github.com/o/r.git"
      )
    ).toBe(false)
  })
})

describe("acquireWorkspace cache reuse", () => {
  function reusableDeps(overrides: Partial<AcquireDeps> = {}) {
    const calls = { clone: 0, fetch: 0, checkout: [] as string[], removed: 0 }
    const base = deps({
      clone: (async (_url: string, destination: string) => {
        calls.clone += 1
        return destination
      }) as AcquireDeps["clone"],
      removeRepoCache: async () => {
        calls.removed += 1
        return true
      },
      headOf: async () => "cached-head",
      remotesOf: async () => [{ name: "origin", url: "https://github.com/o/r.git" }],
      fetchAll: async () => {
        calls.fetch += 1
      },
      checkoutRef: async (_root, ref) => {
        calls.checkout.push(ref)
      },
      ...overrides,
    })
    return { deps: base, calls }
  }

  it("refreshes an existing cache instead of cloning again", async () => {
    const { deps: d, calls } = reusableDeps()
    const handle = await acquireWorkspace({ kind: "git-url", url: "https://github.com/o/r.git" }, d)
    expect(handle.origin).toBe("clone")
    expect(calls.clone).toBe(0)
    expect(calls.fetch).toBe(1)
  })

  it("moves a reused cache onto the requested ref", async () => {
    const { deps: d, calls } = reusableDeps()
    await acquireWorkspace({ kind: "git-url", url: "https://github.com/o/r.git", ref: "v2" }, d)
    expect(calls.checkout).toEqual(["v2"])
  })

  it("clears and re-clones when the cache holds a different repository", async () => {
    const { deps: d, calls } = reusableDeps({
      remotesOf: async () => [{ name: "origin", url: "https://github.com/someone/else.git" }],
    })
    await acquireWorkspace({ kind: "git-url", url: "https://github.com/o/r.git" }, d)
    expect(calls.removed).toBe(1)
    expect(calls.clone).toBe(1)
    expect(calls.fetch).toBe(0)
  })

  it("falls back to cloning when refreshing throws", async () => {
    // A cache is an optimisation; a plugin asking for a workspace still gets one.
    const { deps: d, calls } = reusableDeps({
      fetchAll: async () => {
        throw new Error("network down")
      },
    })
    const handle = await acquireWorkspace({ kind: "git-url", url: "https://github.com/o/r.git" }, d)
    expect(handle.origin).toBe("clone")
    expect(calls.clone).toBe(1)
  })

  it("clones when the runtime supplies no refresh primitives", async () => {
    const { deps: d, calls } = reusableDeps({ fetchAll: undefined, remotesOf: undefined })
    await acquireWorkspace({ kind: "git-url", url: "https://github.com/o/r.git" }, d)
    expect(calls.clone).toBe(1)
  })
})

describe("acquireWorkspace", () => {
  it("resolves the current project to its first open root", async () => {
    const handle = await acquireWorkspace({ kind: "current-project" }, deps())
    expect(handle).toEqual({
      root: "/home/u/project",
      origin: "current-project",
      ephemeral: false,
    })
  })

  it("refuses the current project when nothing is open", async () => {
    await expect(
      acquireWorkspace({ kind: "current-project" }, deps({ openRoots: () => [] }))
    ).rejects.toThrow(/no workspace is open/)
  })

  it("accepts a local path inside an open root", async () => {
    const handle = await acquireWorkspace(
      { kind: "local-path", path: "/home/u/project/packages/api" },
      deps()
    )
    expect(handle.origin).toBe("local-path")
    expect(handle.ephemeral).toBe(false)
  })

  it("refuses a local path outside every open root", async () => {
    // This is the filesystem escape ctx.fs and ctx.git both exist to prevent;
    // acquire must not reopen it.
    await expect(acquireWorkspace({ kind: "local-path", path: "/etc" }, deps())).rejects.toThrow(
      WorkspaceAcquireError
    )
    await expect(
      acquireWorkspace({ kind: "local-path", path: "/home/u/other" }, deps())
    ).rejects.toThrow(/not inside a workspace the user has opened/)
  })

  it("clones a remote into the plugin's own cache, host first", async () => {
    const seen: { url?: string; destination?: string } = {}
    const handle = await acquireWorkspace(
      { kind: "git-url", url: "https://github.com/pallets/flask.git" },
      deps({
        clone: (async (url: string, destination: string) => {
          seen.url = url
          seen.destination = destination
          return destination
        }) as AcquireDeps["clone"],
      })
    )
    expect(seen.url).toBe("https://github.com/pallets/flask.git")
    expect(seen.destination).toBe("/plugins/demo/data/repos/github.com/pallets/flask")
    expect(handle).toMatchObject({
      origin: "clone",
      ephemeral: true,
      remote: { host: "github.com", owner: "pallets", repo: "flask" },
    })
  })

  it("checks out a fresh clone before recording its requested ref and HEAD", async () => {
    const order: string[] = []
    const handle = await acquireWorkspace(
      { kind: "git-url", url: "https://github.com/o/r.git", ref: "v2" },
      deps({
        checkoutRef: async (_root, ref) => {
          order.push(ref)
        },
        headOf: async () => {
          order.push("head")
          return "v2-sha"
        },
      })
    )
    expect(handle.remote?.ref).toBe("v2")
    expect(handle.headRef).toBe("v2-sha")
    expect(order).toEqual(["v2", "head"])
  })

  it("only forwards a host authorized by the installed manifest", async () => {
    let guards: unknown
    await acquireWorkspace(
      {
        kind: "git-url",
        url: "https://git.internal.example/o/r.git",
        allowedHosts: ["git.internal.example"],
      },
      deps({
        allowedCloneHosts: ["git.internal.example"],
        clone: (async (_url: string, destination: string, g: unknown) => {
          guards = g
          return destination
        }) as unknown as AcquireDeps["clone"],
      })
    )
    expect(guards).toEqual({ allowedHosts: ["git.internal.example"] })
  })

  it.each(["git-url", "auto"] as const)(
    "rejects caller-widened hosts for %s before cache access",
    async (kind) => {
      const cache = jest.fn()
      const clone = jest.fn()
      const input = "https://git.internal.example/o/r.git"
      const spec = kind === "git-url" ? { kind, url: input } : { kind, input }
      await expect(
        acquireWorkspace(
          { ...spec, allowedHosts: ["git.internal.example"] },
          deps({ repoCacheDir: cache, clone })
        )
      ).rejects.toThrow(/manifest.*host/i)
      expect(cache).not.toHaveBeenCalled()
      expect(clone).not.toHaveBeenCalled()
    }
  )

  it("replaces enterprise caches without ambient fetch even when their remote matches", async () => {
    const calls: string[] = []
    const fetchAll = jest.fn()
    await acquireWorkspace(
      { kind: "git-url", url: "https://git.example.com/o/r.git" },
      deps({
        allowedCloneHosts: ["git.example.com"],
        authorizeRemote: async () => {
          calls.push("consent")
        },
        repoCacheDir: async () => {
          calls.push("cache")
          return "/cache"
        },
        headOf: async () => "cached",
        remotesOf: async () => [{ name: "origin", url: "https://git.example.com/o/r.git" }],
        fetchAll,
        removeRepoCache: async () => {
          calls.push("remove")
          return true
        },
        clone: async () => {
          calls.push("clone")
          return "/cache"
        },
      })
    )
    expect(calls).toEqual(["consent", "cache", "remove", "clone"])
    expect(fetchAll).not.toHaveBeenCalled()
  })

  it("does not return a misleading ref when checkout fails or is unavailable", async () => {
    const spec = { kind: "git-url" as const, url: "https://github.com/o/r.git", ref: "missing" }
    await expect(acquireWorkspace(spec, deps({ checkoutRef: undefined }))).rejects.toThrow(
      /checkout/i
    )
    await expect(
      acquireWorkspace(
        spec,
        deps({
          checkoutRef: async () => {
            throw new Error("unknown ref")
          },
        })
      )
    ).rejects.toThrow("unknown ref")
  })

  it("keeps enterprise ref checkout inside the isolated clone operation", async () => {
    const clone = jest.fn(async () => "/cache")
    const checkoutRef = jest.fn()
    const handle = await acquireWorkspace(
      { kind: "git-url", url: "https://git.example.com/o/r.git", ref: "v2" },
      deps({
        allowedCloneHosts: ["git.example.com"],
        clone,
        checkoutRef,
      })
    )
    expect(clone).toHaveBeenCalledWith("https://git.example.com/o/r.git", expect.any(String), {
      allowedHosts: ["git.example.com"],
      checkoutRef: "v2",
    })
    expect(handle.remote?.ref).toBe("v2")
    expect(checkoutRef).not.toHaveBeenCalled()
    clone.mockRejectedValueOnce(new Error("isolated checkout failed"))
    await expect(
      acquireWorkspace(
        { kind: "auto", input: "git.example.com/o/r#missing" },
        deps({
          allowedCloneHosts: ["git.example.com"],
          clone,
          checkoutRef,
        })
      )
    ).rejects.toThrow("isolated checkout failed")
  })

  it("routes an auto spec by what the user typed", async () => {
    const remote = await acquireWorkspace({ kind: "auto", input: "pallets/flask" }, deps())
    expect(remote.origin).toBe("clone")

    const local = await acquireWorkspace({ kind: "auto", input: "/home/u/project" }, deps())
    expect(local.origin).toBe("local-path")
  })

  it("refuses a git-url spec that names a path", async () => {
    await expect(
      acquireWorkspace({ kind: "git-url", url: "/home/u/project" }, deps())
    ).rejects.toThrow(/is a path, not a remote/)
  })

  it("records the commit a local checkout is at", async () => {
    // Without this, `changedSince` has no ref to compare against and an empty
    // diff cannot be told apart from a diff nobody could compute.
    const handle = await acquireWorkspace(
      { kind: "current-project" },
      deps({ headOf: async () => "abc123" })
    )
    expect(handle.headRef).toBe("abc123")
  })

  it("records the commit a clone landed on", async () => {
    const seen: string[] = []
    const handle = await acquireWorkspace(
      { kind: "git-url", url: "https://github.com/o/r.git" },
      deps({
        headOf: async (root: string) => {
          seen.push(root)
          return "deadbee"
        },
      })
    )
    expect(handle.headRef).toBe("deadbee")
    // Asked about the checkout, not the user's open project.
    expect(seen).toEqual(["/plugins/demo/data/repos/github.com/o/r"])
  })

  it("omits headRef rather than failing when the path is not a repository", async () => {
    const handle = await acquireWorkspace(
      { kind: "current-project" },
      deps({ headOf: async () => null })
    )
    expect(handle).toEqual({
      root: "/home/u/project",
      origin: "current-project",
      ephemeral: false,
    })
    expect("headRef" in handle).toBe(false)
  })

  it("still hands back the checkout when the git bridge throws", async () => {
    // A directory we can walk and read is worth having even with no git. What
    // is lost is the ability to ask "what changed since" — not the workspace.
    const handle = await acquireWorkspace(
      { kind: "current-project" },
      deps({
        headOf: async () => {
          throw new Error("no git bridge")
        },
      })
    )
    expect(handle.root).toBe("/home/u/project")
    expect(handle.headRef).toBeUndefined()
  })

  it("reports a missing git bridge instead of returning an empty root", async () => {
    // gitCloneGuarded returns "" off-desktop; a handle rooted at "" would walk
    // the process CWD.
    await expect(
      acquireWorkspace(
        { kind: "git-url", url: "https://github.com/o/r.git" },
        deps({ clone: (async () => "") as AcquireDeps["clone"] })
      )
    ).rejects.toThrow(/cloning is unavailable/)
  })
})

describe("releaseWorkspace", () => {
  it("deletes only the cache entry for the clone it was given", async () => {
    const removed: string[][] = []
    const handle = await acquireWorkspace(
      { kind: "git-url", url: "https://github.com/pallets/flask.git" },
      deps()
    )
    await expect(
      releaseWorkspace(handle, {
        removeRepoCache: async (segments) => {
          removed.push(segments)
          return true
        },
      })
    ).resolves.toBe(true)
    expect(removed).toEqual([["github.com", "pallets", "flask"]])
  })

  it("never deletes a checkout it did not create", async () => {
    // Releasing a handle onto the user's own project must drop the reference,
    // not the directory.
    const removeRepoCache = jest.fn()
    const handle = await acquireWorkspace({ kind: "current-project" }, deps())
    await expect(releaseWorkspace(handle, { removeRepoCache })).resolves.toBe(false)
    expect(removeRepoCache).not.toHaveBeenCalled()
  })

  it("reports false when the cache entry was already gone", async () => {
    const handle = await acquireWorkspace({ kind: "auto", input: "o/r" }, deps())
    await expect(releaseWorkspace(handle, { removeRepoCache: async () => false })).resolves.toBe(
      false
    )
  })
})

describe("headless host cache provisioning", () => {
  afterEach(() => jest.restoreAllMocks())

  it("uses only the discovered host root and confines independent plugin and run directories", async () => {
    jest.spyOn(platform, "isHeadlessHost").mockReturnValue(true)
    const roots = jest
      .spyOn(workspaceFs, "listWorkspaceRoots")
      .mockResolvedValue([{ path: "/host/workspaces", source: "headless-workspaces-dir" }])
    const mkdir = jest.spyOn(workspaceFs, "createWorkspaceDir").mockResolvedValue()
    const stat = jest
      .spyOn(workspaceFs, "statWorkspaceFile")
      .mockResolvedValue({ exists: true, isDir: true, size: 0, mtimeMs: null })
    const remove = jest.spyOn(workspaceFs, "deleteWorkspaceEntry").mockResolvedValue()
    const one = defaultAcquireDeps("one", () => [])
    const two = defaultAcquireDeps("two", () => [])
    const first = await one.repoCacheDir(["bot-runs", "run-1"])
    const second = await one.repoCacheDir(["bot-runs", "run-2"])
    const other = await two.repoCacheDir(["bot-runs", "run-1"])
    expect(first).toBe("/host/workspaces/.cognia-plugin-cache/p-6f6e65/repos/bot-runs/run-1")
    expect(new Set([first, second, other]).size).toBe(3)
    expect(roots).toHaveBeenCalledTimes(2)
    expect(mkdir).toHaveBeenCalledWith(
      "/host/workspaces",
      ".cognia-plugin-cache/p-6f6e65/repos/bot-runs/run-1"
    )
    expect(await one.removeRepoCache(["bot-runs", "run-1"])).toBe(true)
    expect(remove).toHaveBeenCalledWith(
      "/host/workspaces",
      ".cognia-plugin-cache/p-6f6e65/repos/bot-runs/run-1",
      true
    )
    stat.mockResolvedValue({ exists: false, isDir: false, size: 0, mtimeMs: null })
    expect(await one.removeRepoCache(["bot-runs", "missing"])).toBe(false)
    expect(remove).toHaveBeenCalledTimes(1)
    for (const segments of [[], [".."], ["a/../../b"], ["\\outside"], ["."]]) {
      await expect(one.repoCacheDir(segments)).rejects.toThrow("Invalid repository cache")
    }
  })

  it("fails closed when the service host has not supplied a physical workspace root", async () => {
    jest.spyOn(platform, "isHeadlessHost").mockReturnValue(true)
    jest
      .spyOn(workspaceFs, "listWorkspaceRoots")
      .mockResolvedValue([{ path: "/unrelated", source: "desktop-project" }])
    const mkdir = jest.spyOn(workspaceFs, "createWorkspaceDir").mockResolvedValue()
    await expect(defaultAcquireDeps("one", () => []).repoCacheDir(["run"])).rejects.toThrow(
      "did not expose"
    )
    expect(mkdir).not.toHaveBeenCalled()
  })
})

it("S2 rechecks plugin provenance at the final Git fetch callback", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  await withPluginExecutionContext("s2-acquire", { personalEgressBlocked: true }, async () => {
    await expect(
      defaultAcquireDeps("s2-acquire", () => []).fetchAll!("/work")
    ).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
  })
})

describe("shared clone ownership", () => {
  const request = { kind: "auto", input: "team/lease" } as const

  it("coalesces concurrent acquisitions but returns distinct, serializable release identities", async () => {
    const removeRepoCache = jest.fn(async () => true)
    const clone = jest.fn(async (_url: string, destination: string) => destination)
    const d = deps({ clone, removeRepoCache })
    const [left, right] = await Promise.all([
      acquireWorkspace(request, d),
      acquireWorkspace(request, d),
    ])
    expect(left.root).toBe(right.root)
    expect(left.id).toEqual(expect.any(String))
    expect(right.id).not.toBe(left.id)
    expect(clone).toHaveBeenCalledTimes(1)
    const old = JSON.parse(JSON.stringify(left))
    expect(await Promise.all([releaseWorkspace(old, d), releaseWorkspace(left, d)])).toEqual([
      false,
      false,
    ])
    expect(removeRepoCache).not.toHaveBeenCalled()
    expect(await releaseWorkspace(right, d)).toBe(true)
    expect(removeRepoCache).toHaveBeenCalledTimes(1)
    const replacement = await acquireWorkspace(request, d)
    expect(await releaseWorkspace(old, d)).toBe(false)
    expect(removeRepoCache).toHaveBeenCalledTimes(1)
    expect(await releaseWorkspace(replacement, d)).toBe(true)
  })

  it("does not derive deletion authority or a destination from a caller-supplied path", async () => {
    const removeRepoCache = jest.fn(async () => true)
    const d = deps({ removeRepoCache })
    const live = await acquireWorkspace({ kind: "auto", input: "team/owned" }, d)
    const remote = { ...live.remote! }
    for (const altered of [
      { ...live, id: undefined },
      { ...live, origin: "local-path" as const },
      { ...live, root: "/workspace/a" },
      { ...live, remote: { ...remote, repo: "different" } },
      { ...live, remote: { ...remote, ref: "other" } },
    ])
      expect(await releaseWorkspace(altered, d)).toBe(false)
    expect(removeRepoCache).not.toHaveBeenCalled()
    expect(await releaseWorkspace(live, d)).toBe(true)
    expect(removeRepoCache).toHaveBeenCalledWith(["github.com", "team", "owned"])
  })

  it("isolates simultaneous refs and never switches or removes the live checkout", async () => {
    const checkoutRef = jest.fn(async () => {})
    const removeRepoCache = jest.fn(async () => true)
    const d = deps({ checkoutRef, removeRepoCache })
    const left = await acquireWorkspace({ kind: "auto", input: "team/branches#main" }, d)
    const right = await acquireWorkspace({ kind: "auto", input: "team/branches#v2" }, d)
    expect(right.root).not.toBe(left.root)
    expect(right.root.startsWith(left.root + "/")).toBe(false)
    expect(checkoutRef.mock.calls).toEqual([
      [left.root, "main"],
      [right.root, "v2"],
    ])
    expect(removeRepoCache).not.toHaveBeenCalled()
    await releaseWorkspace(right, d)
    expect(removeRepoCache).toHaveBeenCalledWith(right.root.split("/repos/")[1].split("/"))
    await releaseWorkspace(left, d)
    expect(removeRepoCache).toHaveBeenLastCalledWith(["github.com", "team", "branches"])
  })

  it("isolates fresh enterprise clones without clearing a live owner's directory", async () => {
    const removeRepoCache = jest.fn(async () => true)
    const d = deps({ allowedCloneHosts: ["git.example.com"], removeRepoCache })
    const spec = { kind: "auto", input: "git.example.com/team/shared" } as const
    const one = await acquireWorkspace(spec, d)
    removeRepoCache.mockClear()
    const two = await acquireWorkspace(spec, d)
    expect(one.root).not.toBe(two.root)
    expect(removeRepoCache).not.toHaveBeenCalledWith(["git.example.com", "team", "shared"])
    await releaseWorkspace(one, d)
    await releaseWorkspace(two, d)
  })

  it("keeps reacquisition behind a pending final deletion and does not replay an old release", async () => {
    let finish!: () => void
    let entered!: () => void
    const wait = new Promise<void>((resolve) => {
      finish = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const clone = jest.fn(async (_url: string, destination: string) => destination)
    const d = deps({
      clone,
      removeRepoCache: async () => {
        entered()
        await wait
        return true
      },
    })
    const spec = { kind: "auto", input: "team/delayed" } as const
    const first = await acquireWorkspace(spec, d)
    const removing = releaseWorkspace(first, d)
    await started
    const next = acquireWorkspace(spec, d)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const observed = clone.mock.calls.length
    finish()
    await removing
    const second = await next
    expect(observed).toBe(1)
    expect(second.id).not.toBe(first.id)
    expect(await releaseWorkspace(first, d)).toBe(false)
    expect(await releaseWorkspace(second, d)).toBe(true)
  })
})

it("reclaims an unclaimed checkout after a failed ref selection without touching another reader", async () => {
  const removeRepoCache = jest.fn(async () => true)
  const d = deps({
    checkoutRef: async (_root, ref) => {
      if (ref === "missing") throw Error("bad ref")
    },
    removeRepoCache,
  })
  const live = await acquireWorkspace({ kind: "auto", input: "team/retry#main" }, d)
  await expect(acquireWorkspace({ kind: "auto", input: "team/retry#missing" }, d)).rejects.toThrow(
    "bad ref"
  )
  expect(removeRepoCache).toHaveBeenCalledTimes(1)
  expect(removeRepoCache).not.toHaveBeenCalledWith(["github.com", "team", "retry"])
  await releaseWorkspace(live, d)
  expect(removeRepoCache).toHaveBeenLastCalledWith(["github.com", "team", "retry"])
})

describe("the default checkout of a requested ref", () => {
  const checkout = jest.mocked(gitCheckoutBranch)
  const move = (ref: string) => defaultAcquireDeps("demo", () => []).checkoutRef!("/clone", ref)

  beforeEach(() => checkout.mockReset())

  it("switches to a branch", async () => {
    checkout.mockResolvedValue(undefined)
    await move("main")
    expect(checkout.mock.calls).toEqual([["/clone", "main"]])
  })

  it("detaches at a tag or a commit, which cannot be switched to", async () => {
    checkout.mockRejectedValueOnce(new Error("a branch is expected, got tag 'v2'"))
    checkout.mockResolvedValueOnce(undefined)
    await move("v2")
    expect(checkout.mock.calls[1]).toEqual(["/clone", "v2", { detach: true }])
  })

  it("reports why the switch failed when neither works", async () => {
    checkout.mockRejectedValueOnce(new Error("invalid reference: gone"))
    checkout.mockRejectedValueOnce(new Error("second"))
    await expect(move("gone")).rejects.toThrow("invalid reference: gone")
  })
})
