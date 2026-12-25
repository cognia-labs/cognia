import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"

import type { DeviceCapabilityCell, DeviceRow } from "./types"
import {
  canOwnTiming,
  type DevicePlannedSection,
  discoveryHostOf,
  pairedHostGrantsFrom,
  planDeviceSections,
  managementRefOf,
  remoteDesktopHostOf,
} from "./section-plan"

const CELL: DeviceCapabilityCell = {
  id: "pty",
  group: "platform",
  state: "reported",
  source: "device-report",
}

function row(overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    ref: "device:a",
    kind: "paired-device",
    label: "Phone",
    isSelf: false,
    adminState: "active",
    reachability: "online",
    liveness: { online: true, lastSeenAt: 1, source: "request" },
    capabilities: [CELL],
    capabilityReportMissing: false,
    grants: [],
    placement: { provides: [], activeUnits: 0, maxUnits: Number.POSITIVE_INFINITY },
    runtime: {
      sandbox: { support: "unsupported", reasonKey: "sandboxNotHosted", connections: [] },
      shellTiers: [],
      workspaces: { support: "unsupported", reasonKey: "workspaceNotHosted" },
      isRoutingTarget: false,
    },
    ...overrides,
  }
}

const ids = (sections: readonly DevicePlannedSection[]) => sections.map((section) => section.id)

describe("discoveryHostOf", () => {
  const routed = { ...row().runtime, isRoutingTarget: true }
  const manifest = buildLocalHostFeatureManifest({
    platform: "tauri",
    deviceGrants: ["process.spawn"],
  })

  it("is this desktop while Cognia works on it", () => {
    const local = { ref: "local", kind: "local", remoteDesktopHost: true } as const
    expect(discoveryHostOf(row({ ...local, runtime: routed }))).toBeNull()
    // The plugins of this window answer for the Host it is routed to.
    expect(discoveryHostOf(row(local))).toBeUndefined()
    expect(
      discoveryHostOf(row({ ...local, remoteDesktopHost: false, runtime: routed }))
    ).toBeUndefined()
  })

  it("is another Host that knows the command, also while Cognia works elsewhere", () => {
    const host = { ref: "host:h1", kind: "remote-host", hostId: "h1" } as const
    expect(discoveryHostOf(row({ ...host, featureManifest: manifest }))).toBe("h1")
    expect(discoveryHostOf(row(host))).toBeUndefined()
    expect(discoveryHostOf(row({ kind: "ssh-host" }))).toBeUndefined()
    const plan = (otherTools: boolean) =>
      ids(planDeviceSections(row({ ...host, featureManifest: manifest }), { otherTools }).sections)
    expect(plan(false)).not.toContain("other-tools")
    expect(plan(true)).toContain("other-tools")
    expect(plan(true).indexOf("other-tools")).toBeLessThan(plan(true).indexOf("remote-desktop"))
  })
})

describe("planDeviceSections", () => {
  it("leads a phone with its grants, and states what it does not host once", () => {
    const plan = planDeviceSections(
      row({
        deviceId: "dev-1",
        wan: { state: "automatic", canWake: false },
        presence: { eventPlane: "ready", attention: "foreground", streams: [] },
      })
    )
    expect(ids(plan.sections)).toEqual([
      "access",
      "wan",
      "presence",
      "event-plane",
      "identity",
      "dispatch",
      "capabilities",
      "placement",
    ])
    expect(plan.notApplicable.map((entry) => entry.id)).toEqual(["sandbox", "workspaces"])
    expect(plan.notApplicable[0]?.reasonKey).toBe("runtime.reason.sandboxNotHosted")
  })

  it("keeps the task-first order when sections drop out, without reshuffling", () => {
    // No WAN summary and no event plane. The record is one column, so nothing
    // is pulled forward to fill a gap beside a short card; the rest close up.
    const plan = planDeviceSections(row({ deviceId: "dev-1" }))
    expect(ids(plan.sections)).toEqual([
      "access",
      "presence",
      "identity",
      "dispatch",
      "capabilities",
      "placement",
    ])
  })

  it("puts what the local machine runs before what it is", () => {
    const plan = planDeviceSections(
      row({
        ref: "local",
        kind: "local",
        isSelf: true,
        runtime: {
          sandbox: { support: "supported", connections: [] },
          shellTiers: [{ tier: "os", available: true }],
          workspaces: { support: "supported" },
          isRoutingTarget: true,
        },
      })
    )
    expect(ids(plan.sections)).toEqual([
      "routing",
      "shell-tiers",
      "workspaces",
      "sandbox",
      "identity",
      "presence",
      "capabilities",
      "placement",
    ])
    // The browser build brokers no remote desktops of its own: its Host does.
    expect(plan.notApplicable.map((entry) => entry.id)).toEqual([
      "access",
      "remote-desktop",
      "dispatch",
    ])
    expect(plan.notApplicable[0]?.reasonKey).toBe("access.notApplicable.local")
    expect(plan.notApplicable[1]?.reasonKey).toBe("remoteDesktop.viaHost")
  })

  it("lists remote desktops after the sandbox on the desktop shell, and on reachable Hosts", () => {
    const runtime = {
      sandbox: { support: "supported" as const, connections: [] },
      shellTiers: [{ tier: "os" as const, available: true }],
      workspaces: { support: "supported" as const },
      isRoutingTarget: true,
    }
    const local = planDeviceSections(
      row({ ref: "local", kind: "local", isSelf: true, remoteDesktopHost: true, runtime })
    )
    expect(ids(local.sections)).toEqual([
      "routing",
      "shell-tiers",
      "workspaces",
      "sandbox",
      "remote-desktop",
      "identity",
      "presence",
      "capabilities",
      "placement",
    ])
    expect(local.notApplicable.map((entry) => entry.id)).not.toContain("remote-desktop")
    expect(
      remoteDesktopHostOf(row({ ref: "local", kind: "local", remoteDesktopHost: true }))
    ).toEqual({ kind: "local" })
    // A flag on any other row is ignored, and no other kind reports its absence.
    const phone = planDeviceSections(row({ deviceId: "dev-1", remoteDesktopHost: true }))
    expect(ids(phone.sections)).not.toContain("remote-desktop")
    expect(phone.notApplicable.map((entry) => entry.id)).not.toContain("remote-desktop")
    expect(remoteDesktopHostOf(row({ deviceId: "dev-1", remoteDesktopHost: true }))).toBeNull()
    // A Host reached over its management channel lists its own targets.
    const pairHost = row({
      ref: "companion:x",
      kind: "remote-host",
      hostId: undefined,
      runtime: { ...runtime, isRoutingTarget: true },
    })
    expect(remoteDesktopHostOf(pairHost)).toEqual({ kind: "remote", hostRef: "companion:x" })
    expect(ids(planDeviceSections(pairHost).sections)).toContain("remote-desktop")
    const unreachable = row({ ref: "companion:y", kind: "remote-host", hostId: undefined })
    expect(remoteDesktopHostOf(unreachable)).toBeNull()
    expect(ids(planDeviceSections(unreachable).sections)).not.toContain("remote-desktop")
    expect(planDeviceSections(unreachable).notApplicable.map((entry) => entry.id)).not.toContain(
      "remote-desktop"
    )
  })

  it("keeps an inactive remote host's workspace card, because it can be probed", () => {
    const plan = planDeviceSections(
      row({
        ref: "host:h1",
        kind: "remote-host",
        hostId: "h1",
        runtime: {
          sandbox: { support: "unsupported", reasonKey: "sandboxIsClientLocal", connections: [] },
          shellTiers: [],
          workspaces: { support: "requires-activation", reasonKey: "activateToInspect" },
          isRoutingTarget: false,
        },
      })
    )
    // The halves already pair (routing with identity, the Host's system with
    // presence), so placement keeps its place after the wide cards.
    expect(ids(plan.sections)).toEqual([
      "always-on",
      "host-secrets",
      "host-updates",
      "host-runtimes",
      "sandbox",
      "workspaces",
      "remote-desktop",
      "routing",
      "identity",
      "host-system",
      "presence",
      "capabilities",
      "dispatch",
      "placement",
    ])
    expect(plan.notApplicable.map((entry) => entry.reasonKey)).toEqual([
      "access.notApplicable.remote-host",
    ])
  })

  it("adds the machine's own section only for a Host this desktop installed", () => {
    const installed = row({
      ref: "host:h1",
      kind: "remote-host",
      hostId: "h1",
      installBinding: { kind: "ssh", profileId: "ssh-1", installedAt: 1 },
    })
    const plain = row({ ref: "host:h2", kind: "remote-host", hostId: "h2" })
    const sections = ids(planDeviceSections(installed).sections)
    expect(sections).toContain("host-install")
    // After the Host's own system details: both describe the machine.
    expect(sections.indexOf("host-install")).toBeGreaterThan(sections.indexOf("host-system"))
    expect(ids(planDeviceSections(plain).sections)).not.toContain("host-install")
    // An SSH box is where an install starts, not a Host that has one.
    expect(
      ids(
        planDeviceSections(
          row({
            ref: "ssh:ssh-1",
            kind: "ssh-host",
            installBinding: { kind: "ssh", profileId: "ssh-1", installedAt: 1 },
          })
        ).sections
      )
    ).not.toContain("host-install")
  })

  it("drops routing for a /pair host the store cannot address and is not routed to", () => {
    const pairHost = row({ ref: "companion:x", kind: "remote-host", hostId: undefined })
    expect(canOwnTiming(pairHost)).toBe(false)
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("routing")
    // Nor can always-on work be moved to it: a move names the host by its id.
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("always-on")
    // Nor can its secrets be managed: they go over a channel named by that id.
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("host-secrets")
    // Nor its updates, for the same reason.
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("host-updates")
    // Nor read its system details or its runtimes.
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("host-system")
    expect(ids(planDeviceSections(pairHost).sections)).not.toContain("host-runtimes")
    const routed = { ...pairHost, runtime: { ...pairHost.runtime, isRoutingTarget: true } }
    expect(ids(planDeviceSections(routed).sections)).toContain("routing")
  })

  it("shows organization models only on a Host that serves this device a person partition", () => {
    const host = row({ ref: "host:org", kind: "remote-host", hostId: "org" })
    expect(ids(planDeviceSections(host).sections)).not.toContain("org-models")
    const single = {
      ...host,
      featureManifest: buildLocalHostFeatureManifest({ platform: "headless" }),
    }
    expect(ids(planDeviceSections(single).sections)).not.toContain("org-models")
    expect(ids(planDeviceSections(single).sections)).not.toContain("org-desktops")
    const org = {
      ...host,
      featureManifest: buildLocalHostFeatureManifest({
        platform: "headless",
        personPartition: true,
        deviceGrants: ["host.observe", "secret.manage", "host.admin", "performance.observe"],
      }),
    }
    const sections = ids(planDeviceSections(org).sections)
    // Right after the host's own secrets: both are keys the Host keeps.
    expect(
      sections.slice(sections.indexOf("host-secrets"), sections.indexOf("host-secrets") + 3)
    ).toEqual(["host-secrets", "org-models", "org-desktops"])
    // A `/pair` Host this app is not routed to cannot be reached at all.
    const unreachable = { ...org, ref: "companion:org", hostId: undefined }
    expect(ids(planDeviceSections(unreachable).sections)).not.toContain("org-models")
  })

  it("says why a device the Host withheld a management grant from has no such section", () => {
    const host = row({ ref: "companion:org", kind: "remote-host", hostId: undefined })
    const routed = { ...host, runtime: { ...host.runtime, isRoutingTarget: true } }
    // An org member's browser, as the P6f rig's Host answers it.
    const member = {
      ...routed,
      featureManifest: buildLocalHostFeatureManifest({
        platform: "headless",
        personPartition: true,
        deviceGrants: [
          "agent.run",
          "client.read",
          "client.write",
          "host.observe",
          "workspace.read",
        ],
      }),
    }
    const plan = planDeviceSections(member)
    for (const id of ["host-secrets", "host-updates", "host-runtimes", "host-system"]) {
      expect(ids(plan.sections)).not.toContain(id)
    }
    // Organization models follow the org role, not a device grant.
    expect(ids(plan.sections)).toContain("org-models")
    // And a member's own desktop is what that section is for.
    expect(ids(plan.sections)).toContain("org-desktops")
    // Stated first in the shared record, in page order, each in its own words.
    expect(plan.notApplicable.slice(0, 4)).toEqual([
      {
        id: "host-secrets",
        labelKey: "hostSecrets.title",
        reasonKey: "notApplicable.missingGrant.secretManage",
      },
      {
        id: "host-updates",
        labelKey: "hostUpdates.title",
        reasonKey: "notApplicable.missingGrant.hostAdmin",
      },
      {
        id: "host-runtimes",
        labelKey: "hostRuntimes.title",
        reasonKey: "notApplicable.missingGrant.hostAdmin",
      },
      {
        id: "host-system",
        labelKey: "hostSystem.title",
        reasonKey: "notApplicable.missingGrant.performanceObserve",
      },
    ])

    // One grant held, the others not: only the missing ones move.
    const observer = {
      ...member,
      featureManifest: buildLocalHostFeatureManifest({
        platform: "headless",
        deviceGrants: ["host.observe", "performance.observe"],
      }),
    }
    expect(ids(planDeviceSections(observer).sections)).toContain("host-system")
    expect(planDeviceSections(observer).notApplicable.map((entry) => entry.id)).not.toContain(
      "host-system"
    )

    // Unknown grants (no manifest, or a Host that could not name them) keep
    // every section: the Host's own refusal stays the answer.
    for (const unknown of [
      routed,
      {
        ...routed,
        featureManifest: buildLocalHostFeatureManifest({
          platform: "headless",
          deviceGrants: null,
        }),
      },
    ]) {
      const sections = ids(planDeviceSections(unknown).sections)
      expect(sections).toEqual(
        expect.arrayContaining(["host-secrets", "host-updates", "host-runtimes", "host-system"])
      )
      expect(planDeviceSections(unknown).notApplicable.map((entry) => entry.id)).not.toContain(
        "host-secrets"
      )
    }

    // A Host this app cannot reach says nothing about management at all.
    const unreachable = { ...member, runtime: { ...member.runtime, isRoutingTarget: false } }
    expect(planDeviceSections(unreachable).notApplicable.map((entry) => entry.id)).not.toContain(
      "host-secrets"
    )
  })

  it("waits for the paired Host's grants before planning a section that needs one", () => {
    const host = row({ ref: "companion:org", kind: "remote-host", hostId: undefined })
    const routed = { ...host, runtime: { ...host.runtime, isRoutingTarget: true } }
    const managed = ["host-secrets", "host-updates", "host-runtimes", "host-system"]

    // Still being read: neither a section that would ask nor a reason it cannot.
    const pending = planDeviceSections({ ...routed, pairedHostGrants: "pending" })
    for (const id of managed) expect(ids(pending.sections)).not.toContain(id)
    expect(pending.notApplicable.map((entry) => entry.id)).not.toContain("host-secrets")

    // The boot provider's copy stands in until the row reads its own manifest.
    const member = planDeviceSections({
      ...routed,
      pairedHostGrants: ["agent.run", "host.observe", "performance.observe"],
    })
    expect(ids(member.sections)).toContain("host-system")
    expect(ids(member.sections)).not.toContain("host-secrets")
    expect(member.notApplicable.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(["host-secrets", "host-updates", "host-runtimes"])
    )

    // The row's own manifest wins over the snapshot's.
    const own = planDeviceSections({
      ...routed,
      pairedHostGrants: "pending",
      featureManifest: buildLocalHostFeatureManifest({
        platform: "headless",
        deviceGrants: ["host.observe", "secret.manage"],
      }),
    })
    expect(ids(own.sections)).toContain("host-secrets")
    expect(ids(own.sections)).not.toContain("host-updates")
  })

  it("reads the paired Host's grants off the runtime snapshot", () => {
    expect(pairedHostGrantsFrom(undefined)).toBe("pending")
    expect(
      pairedHostGrantsFrom({ compatible: true, operations: [], grants: ["agent.run"] })
    ).toEqual(["agent.run"])
    // An incompatible Host leaves them unknown, so its refusal decides.
    expect(
      pairedHostGrantsFrom({ compatible: false, operations: [], grants: ["agent.run"] })
    ).toBeUndefined()
  })

  it("manages the /pair Host this app is connected to over the app's own connection", () => {
    const pairHost = row({ ref: "companion:x", kind: "remote-host", hostId: undefined })
    const routed = { ...pairHost, runtime: { ...pairHost.runtime, isRoutingTarget: true } }
    expect(managementRefOf(routed)).toBe("companion:x")
    expect(managementRefOf(pairHost)).toBeNull()
    const sections = ids(planDeviceSections(routed).sections)
    expect(sections).toContain("host-secrets")
    expect(sections).toContain("host-updates")
    expect(sections).toContain("host-runtimes")
    expect(sections).toContain("host-system")
    // Still nothing to move: a client paired to it already runs everything there.
    expect(sections).not.toContain("always-on")
    // A store host is managed by its store id, routed or not.
    expect(managementRefOf(row({ ref: "host:h1", kind: "remote-host", hostId: "h1" }))).toBe("h1")
    expect(managementRefOf(row({ ref: "device:a", kind: "paired-device" }))).toBeNull()
  })

  it("moves a worker's missing capability vocabulary into the shared record", () => {
    const plan = planDeviceSections(
      row({
        ref: "worker:w",
        kind: "worker",
        capabilities: [],
        runtime: {
          sandbox: { support: "unsupported", reasonKey: "sandboxIsClientLocal", connections: [] },
          shellTiers: [],
          workspaces: { support: "unsupported", reasonKey: "workerNoRoutingPlane" },
          isRoutingTarget: false,
        },
      })
    )
    expect(ids(plan.sections)).toEqual(["identity", "presence", "dispatch", "placement"])
    expect(plan.notApplicable.map((entry) => entry.id)).toEqual([
      "capabilities",
      "access",
      "sandbox",
      "workspaces",
    ])
  })

  it("gives an SSH host its two real cards and one record for the rest", () => {
    const plan = planDeviceSections(
      row({ ref: "ssh:p1", kind: "ssh-host", capabilities: [], deviceId: undefined })
    )
    expect(ids(plan.sections)).toEqual(["ssh", "files", "identity", "presence"])
    expect(plan.notApplicable.map((entry) => entry.id)).toEqual([
      "capabilities",
      "access",
      "runtime",
      "dispatch",
      "placement",
    ])
    expect(plan.notApplicable.find((entry) => entry.id === "runtime")?.reasonKey).toBe(
      "runtime.reason.sshShellOnly"
    )
  })

  it("never lists one card twice or in both halves of the plan", () => {
    for (const kind of ["local", "paired-device", "remote-host", "worker", "ssh-host"] as const) {
      const plan = planDeviceSections(row({ kind, hostId: "h", deviceId: "d" }))
      const sectionIds = ids(plan.sections)
      expect(new Set(sectionIds).size).toBe(sectionIds.length)
      for (const entry of plan.notApplicable) {
        expect(sectionIds).not.toContain(entry.id)
      }
    }
  })
})

// The record carries no widths: every chapter takes the full pane.
it("plans chapters by id alone, with no width to honour", () => {
  const plan = planDeviceSections(row({ deviceId: "dev-1" }))
  for (const section of plan.sections) expect(Object.keys(section)).toEqual(["id"])
  expect(Object.keys(plan).sort()).toEqual(["notApplicable", "sections"])
})
