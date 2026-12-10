import { resolveEffectiveWorkspaceAccess } from "./effective-access"

describe("resolveEffectiveWorkspaceAccess (F07)", () => {
  it("returns full verdict with no limits when all layers permit access", () => {
    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "ready",
        collabActionCount: 3,
        workspaceArchived: false,
        folderTrust: "trusted",
        pairedClient: false,
      })
    ).toEqual({ verdict: "full", limits: [] })
  })

  it("reports blocking limits across lifecycle, folder trust and collaboration layers", () => {
    const result = resolveEffectiveWorkspaceAccess({
      collabStatus: "ready",
      collabRefreshError: "offline",
      collabActionCount: 0,
      workspaceArchived: true,
      folderTrust: "restricted",
      pairedClient: true,
    })
    expect(result.verdict).toBe("blocked")
    expect(result.limits.map((l) => `${l.layer}:${l.code}`)).toEqual([
      "lifecycle:workspace_archived",
      "trust:folder_untrusted",
      "collab:collab_stale",
      "collab:collab_no_actions",
      "device:paired_client_host_managed",
    ])
  })

  it("marks verdict limited when only warning or info limits are active", () => {
    const result = resolveEffectiveWorkspaceAccess({
      collabStatus: "ready",
      collabRefreshError: "network timeout",
      collabActionCount: 2,
      workspaceArchived: false,
      folderTrust: "trusted",
      pairedClient: true,
    })
    expect(result.verdict).toBe("limited")
    expect(result.limits).toEqual([
      { layer: "collab", code: "collab_stale", severity: "warning" },
      { layer: "device", code: "paired_client_host_managed", severity: "info" },
    ])
  })

  it("handles hidden, error, unavailable, loading and omitted collab action counts", () => {
    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "hidden",
        workspaceArchived: false,
        folderTrust: "no-folders",
        pairedClient: false,
      })
    ).toEqual({
      verdict: "blocked",
      limits: [{ layer: "collab", code: "collab_hidden", severity: "blocking" }],
    })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "error",
        workspaceArchived: false,
        folderTrust: "unknown",
        pairedClient: false,
      })
    ).toEqual({
      verdict: "limited",
      limits: [{ layer: "collab", code: "collab_error", severity: "warning" }],
    })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "unavailable",
        workspaceArchived: false,
        folderTrust: "trusted",
        pairedClient: false,
      })
    ).toEqual({ verdict: "full", limits: [] })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "loading",
        workspaceArchived: false,
        folderTrust: "trusted",
        pairedClient: false,
      })
    ).toEqual({ verdict: "full", limits: [] })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "ready",
        workspaceArchived: false,
        folderTrust: "trusted",
        pairedClient: false,
      })
    ).toEqual({
      verdict: "blocked",
      limits: [{ layer: "collab", code: "collab_no_actions", severity: "blocking" }],
    })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "ready",
        collabActionCount: 2,
        workspaceArchived: false,
        sharedWorkspaceState: "archived",
        folderTrust: "no-folders",
        pairedClient: false,
      })
    ).toEqual({
      verdict: "blocked",
      limits: [{ layer: "lifecycle", code: "workspace_archived", severity: "blocking" }],
    })

    expect(
      resolveEffectiveWorkspaceAccess({
        collabStatus: "ready",
        collabActionCount: 2,
        workspaceArchived: false,
        sharedWorkspaceState: "retired",
        folderTrust: "no-folders",
        pairedClient: false,
      })
    ).toEqual({
      verdict: "blocked",
      limits: [{ layer: "lifecycle", code: "workspace_retired", severity: "blocking" }],
    })
  })
})
