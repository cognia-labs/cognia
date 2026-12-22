import type { HostDeviceSummaryInput } from "@/lib/devices/types"
import type { PairedDeviceRow } from "@cognia/plugin-contract/types/mobile/paired-device"
import type { TerminalParticipant } from "../types"
import {
  COMPANION_CLIENT_PREFIX,
  DESKTOP_CLIENT_ID,
  deviceIdOfClient,
  mergeDevicesWithRoster,
  participantLabel,
  projectRoster,
} from "./roster"

const desktop: TerminalParticipant = {
  clientId: DESKTOP_CLIENT_ID,
  deviceId: null,
  local: true,
  role: "controller",
}
const phone: TerminalParticipant = {
  clientId: `${COMPANION_CLIENT_PREFIX}dev-1`,
  deviceId: "dev-1",
  local: false,
  role: "viewer",
}

function device(overrides: Partial<PairedDeviceRow> = {}): PairedDeviceRow {
  return {
    deviceId: "dev-1",
    label: "Max's iPhone",
    platform: "ios",
    pubkey: "pk",
    pairedAt: 1,
    allowRemoteControl: false,
    allowAgentControl: false,
    allowRemoteTerminal: false,
    allowLockedComputerUse: false,
    ...overrides,
  } as PairedDeviceRow
}

describe("deviceIdOfClient", () => {
  it("parses companion client ids and rejects everything else", () => {
    expect(deviceIdOfClient("companion:dev-1")).toBe("dev-1")
    expect(deviceIdOfClient("companion:")).toBeNull()
    expect(deviceIdOfClient("desktop")).toBeNull()
  })
})

describe("projectRoster", () => {
  it("marks the roster unknown for hosts that predate participants and keeps the count", () => {
    const roster = projectRoster({ id: "s", currentController: "desktop", attachedClients: 3 })
    expect(roster).toEqual({
      sessionId: "s",
      known: false,
      participants: [],
      controllerId: "desktop",
      remote: [],
      shared: false,
      attachedCount: 3,
    })
    expect(projectRoster({ id: "s", projectId: null } as never).attachedCount).toBe(0)
  })

  it("derives controller, remote set and shared flag from the roster", () => {
    const roster = projectRoster({
      id: "s",
      participants: [desktop, phone],
      currentController: "stale-value",
      attachedClients: 99,
    })
    expect(roster.known).toBe(true)
    expect(roster.controllerId).toBe(DESKTOP_CLIENT_ID)
    expect(roster.remote).toEqual([phone])
    expect(roster.shared).toBe(true)
    expect(roster.attachedCount).toBe(2)
  })

  it("falls back to currentController when nobody in the roster holds the lease", () => {
    const viewerOnly = { ...desktop, role: "viewer" as const }
    expect(
      projectRoster({ id: "s", participants: [viewerOnly], currentController: null }).controllerId
    ).toBeNull()
    expect(
      projectRoster({ id: "s", participants: [viewerOnly], currentController: "x" }).controllerId
    ).toBe("x")
    expect(projectRoster({ id: "s", participants: [viewerOnly] }).shared).toBe(false)
  })
})

function hostDevice(overrides: Partial<HostDeviceSummaryInput> = {}): HostDeviceSummaryInput {
  return {
    deviceId: "dev-1",
    displayName: "Phone",
    role: "owner",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    capabilities: [],
    ...overrides,
  }
}

describe("mergeDevicesWithRoster", () => {
  it("offers a restricted device no terminal, whatever the mirror says", () => {
    const [row] = mergeDevicesWithRoster(
      [device({ allowRemoteTerminal: true })],
      { hostDevices: new Map([["dev-1", hostDevice({ role: "member", restricted: true })]]) },
      { participants: [] }
    )
    expect(row).toMatchObject({
      terminalGranted: false,
      grantable: false,
      reasonKey: "restrictedDevice",
    })
  })

  it("reads somebody else's grant as off, and a Host-side suspension as blocked", () => {
    const [row] = mergeDevicesWithRoster(
      [device()],
      {
        hostPersonUserId: "usr_ada",
        hostDevices: new Map([
          [
            "dev-1",
            hostDevice({ userId: "usr_bob", status: "suspended", capabilities: ["terminal.open"] }),
          ],
        ]),
      },
      { participants: [] }
    )
    expect(row).toMatchObject({ terminalGranted: false, reasonKey: "ownerMismatch", blocked: true })
  })

  it("prefers the host grant snapshot, falls back to the Dexie mirror, and flags attachment", () => {
    const rows = mergeDevicesWithRoster(
      [
        device(),
        device({ deviceId: "dev-2", label: "Tablet", allowRemoteTerminal: true }),
        device({ deviceId: "dev-3", label: "Old", revokedAt: 5 }),
        device({ deviceId: "dev-4", label: "Paused", pausedAt: 5, allowRemoteTerminal: true }),
      ],
      { hostDevices: new Map([["dev-1", hostDevice({ capabilities: ["terminal.open"] })]]) },
      { participants: [desktop, phone] }
    )
    expect(rows.map((r) => [r.deviceId, r.terminalGranted, r.blocked, r.attached, r.role])).toEqual(
      [
        ["dev-1", true, false, true, "viewer"],
        ["dev-2", true, false, false, null],
        ["dev-3", false, true, false, null],
        ["dev-4", true, true, false, null],
      ]
    )
    expect(rows[0]).toMatchObject({ label: "Max's iPhone", platform: "ios" })
  })

  it("matches attachment by client id when the participant carries no deviceId", () => {
    const rows = mergeDevicesWithRoster(
      [device()],
      {},
      {
        participants: [{ ...phone, deviceId: null, role: "controller" }],
      }
    )
    expect(rows[0].attached).toBe(true)
    expect(rows[0].role).toBe("controller")
    expect(rows[0].terminalGranted).toBe(false)
  })

  it("never offers a terminal to a paired browser extension", () => {
    // A browser holds only `browser.submit` and `browser.read-own`; a terminal
    // grant would widen a device class the design keeps closed.
    const rows = mergeDevicesWithRoster(
      [device(), device({ deviceId: "browser-1", label: "Chrome", platform: "browser" })],
      {},
      { participants: [] }
    )
    expect(rows.map((row) => row.deviceId)).toEqual([device().deviceId])
  })
})

describe("participantLabel", () => {
  const devices = [device()]
  it("labels the desktop, known devices, unknown devices, and foreign clients", () => {
    expect(participantLabel(desktop, devices, "This device")).toBe("This device")
    expect(participantLabel({ ...desktop, local: false }, devices, "Me")).toBe("Me")
    expect(participantLabel(phone, devices, "Me")).toBe("Max's iPhone")
    expect(
      participantLabel({ ...phone, deviceId: "dev-9", clientId: "companion:dev-9" }, devices, "Me")
    ).toBe("dev-9")
    expect(
      participantLabel({ clientId: "cli-tool", deviceId: null, local: false }, devices, "Me")
    ).toBe("cli-tool")
  })
})
