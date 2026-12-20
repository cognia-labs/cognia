import type {
  ContextPanelDefinition,
  ContextResource,
} from "@cognia/plugin-contract/types/context-workbench"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import {
  isDirectRecovery,
  panelUnavailability,
  resolveHostAvailability,
  resolveWorkspaceAvailability,
  unavailabilityKey,
  type HostContextPanelDefinition,
  type WorkspaceAvailabilityFacts,
} from "./panel-availability"

const sessionResource: ContextResource = { kind: "session", sessionId: "s1", capabilities: [] }

function facts(overrides: Partial<WorkspaceAvailabilityFacts> = {}): WorkspaceAvailabilityFacts {
  return {
    workspaceBackend: true,
    targetKind: null,
    connectionState: "online",
    platform: "web",
    sessionId: "s1",
    session: { projectId: "p1" },
    projects: [{ id: "p1", roots: [{ id: "r1", path: "/repo", isPrimary: true }] }],
    projectDialogs: true,
    canMoveToWorkspace: true,
    ...overrides,
  }
}

describe("resolveHostAvailability", () => {
  it("asks an unpaired browser to pair a Host, through the shared /pair route", () => {
    expect(
      resolveHostAvailability({
        workspaceBackend: false,
        targetKind: "standalone",
        connectionState: "offline",
        platform: "web",
      })
    ).toEqual({
      reason: "host-not-paired",
      recovery: {
        kind: "connect-host",
        intent: "pair",
        destination: { kind: "route", href: "/pair?mode=add" },
      },
    })
  })

  it("offers the recover route for a paired Host that is offline", () => {
    expect(
      resolveHostAvailability({
        workspaceBackend: true,
        targetKind: "companion",
        connectionState: "offline",
        platform: "web",
      })
    ).toEqual({
      reason: "host-offline",
      recovery: {
        kind: "connect-host",
        intent: "reconnect",
        destination: { kind: "route", href: "/pair?mode=recover&state=offline" },
      },
    })
  })

  /** Every boot and reconnect passes through `connecting`; flagging it flickers. */
  it("does not flag a Host that is still connecting", () => {
    expect(
      resolveHostAvailability({
        workspaceBackend: true,
        targetKind: "companion",
        connectionState: "connecting",
        platform: "web",
      })
    ).toBeNull()
  })

  it("routes the desktop to its own connectivity settings", () => {
    expect(
      resolveHostAvailability({
        workspaceBackend: false,
        targetKind: null,
        connectionState: "online",
        platform: "tauri",
      })?.recovery
    ).toEqual({ kind: "connect-host", intent: "pair", destination: { kind: "local-settings" } })
  })

  it("is available on a native Host", () => {
    expect(
      resolveHostAvailability({
        workspaceBackend: true,
        targetKind: null,
        connectionState: "online",
        platform: "tauri",
      })
    ).toBeNull()
  })
})

describe("resolveWorkspaceAvailability", () => {
  it("is available for a conversation in a workspace with a folder", () => {
    expect(resolveWorkspaceAvailability(facts())).toBeNull()
  })

  it("puts the Host ahead of anything the conversation lacks", () => {
    expect(
      resolveWorkspaceAvailability(
        facts({ workspaceBackend: false, sessionId: null, session: null })
      )?.reason
    ).toBe("host-not-paired")
  })

  it("names a missing conversation, with nothing to recover", () => {
    expect(resolveWorkspaceAvailability(facts({ sessionId: null, session: null }))).toEqual({
      reason: "no-session",
    })
  })

  it("says nothing while the conversation row is still loading", () => {
    expect(resolveWorkspaceAvailability(facts({ session: undefined }))).toBeNull()
  })

  it("offers the move-to-workspace menu for a conversation in no workspace", () => {
    expect(resolveWorkspaceAvailability(facts({ session: {} }))).toEqual({
      reason: "no-project",
      recovery: { kind: "link-project", sessionId: "s1" },
    })
  })

  it("drops the move when there is nowhere to move the conversation", () => {
    expect(resolveWorkspaceAvailability(facts({ session: {}, canMoveToWorkspace: false }))).toEqual(
      { reason: "no-project" }
    )
  })

  /** A managed task copy has a root of its own; the editor follows it. */
  it("does not flag a conversation without a workspace that has an execution root", () => {
    expect(
      resolveWorkspaceAvailability(
        facts({
          session: {
            executionContext: {
              location: "managedWorktree",
              workspaceBinding: { kind: "managed", workspaceId: "ws-1" },
              execution: { roots: [{ role: "primary", aliasPath: "/leases/task-copy" }] },
              taskWorkspace: {},
            } as unknown as SessionExecutionContext,
          },
        })
      )
    ).toBeNull()
  })

  it("opens the workspace manager on a workspace without a folder", () => {
    expect(resolveWorkspaceAvailability(facts({ projects: [{ id: "p1", roots: [] }] }))).toEqual({
      reason: "no-project-root",
      recovery: { kind: "configure-project", projectId: "p1" },
    })
  })

  it("offers no editor where no dialog host would answer", () => {
    expect(
      resolveWorkspaceAvailability(
        facts({ projects: [{ id: "p1", roots: [] }], projectDialogs: false })
      )
    ).toEqual({ reason: "no-project-root" })
  })
})

describe("panelUnavailability", () => {
  const base: ContextPanelDefinition = {
    id: "p",
    activity: "workspace",
    labelKey: "x",
    appliesTo: () => true,
    renderer: () => null,
  }

  it("reads a host panel's declaration", () => {
    const panel: HostContextPanelDefinition = {
      ...base,
      unavailable: (resource) => (resource.kind === "session" ? { reason: "no-session" } : null),
    }
    expect(panelUnavailability(panel, sessionResource)).toEqual({ reason: "no-session" })
  })

  it("treats a plugin panel, which declares nothing, as available", () => {
    expect(panelUnavailability(base, sessionResource)).toBeNull()
  })
})

describe("isDirectRecovery / unavailabilityKey", () => {
  it("runs Host and project editors from a menu, but not the workspace choice", () => {
    expect(
      isDirectRecovery({
        kind: "connect-host",
        intent: "pair",
        destination: { kind: "local-settings" },
      })
    ).toBe(true)
    expect(isDirectRecovery({ kind: "configure-project", projectId: "p" })).toBe(true)
    expect(isDirectRecovery({ kind: "link-project", sessionId: "s" })).toBe(false)
    expect(isDirectRecovery(undefined)).toBe(false)
  })

  it("changes whenever the reason or its recovery does", () => {
    const keys = new Set([
      unavailabilityKey(null),
      unavailabilityKey({ reason: "no-session" }),
      unavailabilityKey({
        reason: "no-project",
        recovery: { kind: "link-project", sessionId: "a" },
      }),
      unavailabilityKey({
        reason: "no-project",
        recovery: { kind: "link-project", sessionId: "b" },
      }),
      unavailabilityKey({
        reason: "no-project-root",
        recovery: { kind: "configure-project", projectId: "a" },
      }),
      unavailabilityKey({
        reason: "host-offline",
        recovery: {
          kind: "connect-host",
          intent: "reconnect",
          destination: { kind: "route", href: "/pair?mode=recover" },
        },
      }),
    ])
    expect(keys.size).toBe(6)
  })
})
