import {
  HostUpdateUnsupportedError,
  HostUpdateVersionCheckUnsupportedError,
  type HostUpdateStatus,
} from "@/lib/remote-host/host-update"

import { createHostAdapter, hostCandidate, type HostAdapterDeps } from "./host-adapter"

const status = (overrides: Partial<HostUpdateStatus> = {}): HostUpdateStatus => ({
  install: "native",
  currentVersion: "1.4.0",
  channel: "beta",
  autoUpdate: true,
  phase: "available",
  available: { version: "1.5.0", criticality: "critical", releaseNotes: "Notes" },
  installRequested: false,
  ...overrides,
})

const context = { channel: "stable" as const, rolloutBucket: 0, manual: true, catalog: null }

function deps(overrides: Partial<HostAdapterDeps> = {}): HostAdapterDeps {
  return {
    listHosts: () => [
      { id: "mini", label: "Mac mini" },
      { id: "nas", label: "NAS" },
      { id: "old", label: "Old host" },
    ],
    readStatus: async (id) => {
      if (id === "old") throw new HostUpdateUnsupportedError()
      if (id === "nas") return status({ phase: "idle", available: undefined })
      return status()
    },
    install: async () => status({ installRequested: true }),
    ...overrides,
  }
}

describe("host adapter", () => {
  it("offers one row per host with a release, named for the host", async () => {
    const candidates = await createHostAdapter(deps()).check(context)
    expect(candidates).toEqual([
      expect.objectContaining({
        assetId: "mini",
        kind: "host-server",
        executor: "cognia-host",
        displayName: "Mac mini",
        currentVersion: "1.4.0",
        targetVersion: "1.5.0",
        channel: "beta",
        criticality: "critical",
        provenance: "verified",
      }),
    ])
  })

  it("leaves out a host that cannot install updates itself", () => {
    expect(
      hostCandidate({ id: "h", label: "h" }, status({ install: "unmanaged" }), "stable")
    ).toBeNull()
    expect(
      hostCandidate(
        { id: "h", label: "h" },
        status({ channel: "x" as never, available: { version: "2", criticality: "odd" } }),
        "stable"
      )
    ).toMatchObject({ channel: "stable", criticality: "routine" })
  })

  it("exists only while an always-on host is paired", () => {
    expect(createHostAdapter(deps({ listHosts: () => [] })).isSupported()).toBe(false)
    expect(createHostAdapter(deps()).isSupported()).toBe(true)
  })

  it("asks the host to update and waits for it to report back", async () => {
    const install = jest.fn(async () => status({ installRequested: true }))
    const adapter = createHostAdapter(deps({ install }))
    const [candidate] = await adapter.check(context)
    await expect(adapter.apply(candidate, { consented: true })).resolves.toEqual({
      state: "awaiting-host",
    })
    expect(install).toHaveBeenCalledWith("mini", { expectedVersion: "1.5.0" })
  })

  it("names why an update could not be asked for", async () => {
    const [candidate] = await createHostAdapter(deps()).check(context)
    const old = createHostAdapter(
      deps({
        install: async () => {
          throw new HostUpdateUnsupportedError()
        },
      })
    )
    await expect(old.apply(candidate, { consented: true })).resolves.toMatchObject({
      state: "failed",
      failure: { kind: "unsupported", code: "host_update_unsupported" },
    })
    const busy = createHostAdapter(
      deps({
        install: async () => {
          throw new Error("an update operation is already running")
        },
      })
    )
    await expect(busy.apply(candidate, { consented: true })).resolves.toMatchObject({
      state: "failed",
      failure: { code: "host_update_refused" },
    })
  })

  it("reports offline and unsupported hosts separately in checkDetailed (HU-23)", async () => {
    const adapter = createHostAdapter(
      deps({
        listHosts: () => [
          { id: "mini", label: "Mac mini" },
          { id: "down", label: "Offline host" },
          { id: "old", label: "Old host" },
        ],
        readStatus: async (id) => {
          if (id === "down") throw new Error("ECONNREFUSED")
          if (id === "old") throw new HostUpdateUnsupportedError()
          return status()
        },
      })
    )
    const detailed = await adapter.checkDetailed!(context)
    expect(detailed.candidates.map((c) => c.assetId)).toEqual(["mini"])
    expect(detailed.failedAssets).toEqual([
      {
        assetId: "down",
        displayName: "Offline host",
        failure: { kind: "network", code: "host_unreachable", recoveryActionKey: "retry" },
      },
      {
        assetId: "old",
        displayName: "Old host",
        failure: { kind: "unsupported", code: "host_update_unsupported" },
      },
    ])
  })

  it("reconciles an interrupted host install against live host status (HU-17)", async () => {
    const adapter = createHostAdapter(
      deps({
        readStatus: async () => status({ installRequested: true, phase: "installing" }),
      })
    )
    await expect(
      adapter.reconcileInterrupted!({
        assetId: "mini",
        kind: "host-server",
        state: "installing",
        targetVersion: "1.5.0",
      })
    ).resolves.toEqual({ state: "awaiting-host" })
  })

  it("pins artifact identity and surfaces candidate_changed drift on install (HU-04)", async () => {
    const install = jest.fn(async () => {
      throw new Error("candidate_changed: available release is 2.0.0, not 1.5.0")
    })
    const adapter = createHostAdapter(
      deps({
        readStatus: async (id) =>
          id === "mini"
            ? status({
                available: {
                  version: "1.5.0",
                  criticality: "critical",
                  artifactId: "sha256:abc",
                },
              })
            : status({ phase: "idle", available: undefined }),
        install,
      })
    )
    const [candidate] = await adapter.check(context)
    const result = await adapter.apply(candidate, { consented: true })
    expect(install).toHaveBeenCalledWith("mini", {
      expectedVersion: "1.5.0",
      expectedArtifact: "sha256:abc",
    })
    expect(result).toEqual({
      state: "failed",
      failure: { kind: "unknown", code: "candidate_changed", recoveryActionKey: "retry" },
    })
  })

  it("surfaces host_update_version_check_unsupported with retry and forwards explicit legacy fallback (HU-04)", async () => {
    const install = jest
      .fn()
      .mockRejectedValueOnce(new HostUpdateVersionCheckUnsupportedError())
      .mockResolvedValueOnce(status({ installRequested: true }))
    const adapter = createHostAdapter(deps({ install }))
    const [candidate] = await adapter.check(context)

    const refused = await adapter.apply(candidate, { consented: true })
    expect(refused).toEqual({
      state: "failed",
      failure: {
        kind: "unsupported",
        code: "host_update_version_check_unsupported",
        recoveryActionKey: "retry",
      },
    })

    const confirmed = await adapter.apply(candidate, {
      consented: true,
      allowUnverifiedHostVersion: true,
    })
    expect(confirmed).toEqual({ state: "awaiting-host" })
    expect(install).toHaveBeenLastCalledWith("mini", {
      expectedVersion: "1.5.0",
      allowUnverifiedFallback: true,
    })
  })

  it("reports verified on reconcileInterrupted when targetVersion is already running even during a new check (HU-17)", async () => {
    const adapter = createHostAdapter(
      deps({
        readStatus: async () => status({ currentVersion: "1.5.0", phase: "checking" }),
      })
    )
    await expect(
      adapter.reconcileInterrupted?.({
        assetId: "mini",
        kind: "host-server",
        state: "installing",
        targetVersion: "1.5.0",
      })
    ).resolves.toEqual({ state: "verified" })
  })

  it("keeps awaiting-host during trial or rolling-back even when currentVersion matches targetVersion (HU-15, HU-17)", async () => {
    for (const phase of ["trial", "rolling-back"] as const) {
      const adapter = createHostAdapter(
        deps({
          readStatus: async () => status({ currentVersion: "1.5.0", phase }),
        })
      )
      await expect(
        adapter.reconcileInterrupted?.({
          assetId: "mini",
          kind: "host-server",
          state: "installing",
          targetVersion: "1.5.0",
        })
      ).resolves.toEqual({ state: "awaiting-host" })
    }
  })
})
