import {
  __resetOfferedHostStateActionsForTesting,
  HostStateActionNotOfferedError,
  aiSdkMinimalAvailableIn,
  hostStateActionOffered,
  offeredHostStateActionsVersion,
  publishOfferedHostStateActions,
  refreshOfferedHostStateActions,
  retractOfferedHostStateActions,
  subscribeOfferedHostStateActions,
} from "./host-state-offered-actions"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

beforeEach(() => __resetOfferedHostStateActionsForTesting())
afterEach(() => __resetRuntimeSnapshotForTesting())

describe("offered HostState actions", () => {
  it("requires a local shell or a paired execution Host advertising the new mode", () => {
    const local = { target: null, vaultState: "unavailable", connectionState: "offline" } as const
    expect(aiSdkMinimalAvailableIn(local, "tauri")).toBe(true)
    expect(aiSdkMinimalAvailableIn(local, "headless")).toBe(true)
    expect(aiSdkMinimalAvailableIn(local, "web")).toBe(false)
    expect(aiSdkMinimalAvailableIn(local, "mobile")).toBe(false)
    const paired = {
      target: { id: "paired", kind: "companion", platform: "mobile", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["host_state_submit", "host_state_ai_sdk_minimal"] },
    } as const
    expect(aiSdkMinimalAvailableIn(paired, "mobile")).toBe(true)
    expect(
      aiSdkMinimalAvailableIn(
        { ...paired, host: { ...paired.host, personPartition: true } },
        "mobile"
      )
    ).toBe(false)
    expect(
      aiSdkMinimalAvailableIn(
        { ...paired, host: { ...paired.host, operations: ["host_state_submit"] } },
        "web"
      )
    ).toBe(false)
    expect(
      aiSdkMinimalAvailableIn(
        { ...paired, host: { ...paired.host, operations: ["host_state_ai_sdk_minimal"] } },
        "web"
      )
    ).toBe(false)
  })

  it("reads as offered when nothing is known", () => {
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(true)
    expect(hostStateActionOffered("turn.steer", undefined)).toBe(true)
    publishOfferedHostStateActions("target-a", undefined)
    // A Host that names no restriction restricts nothing.
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(true)
  })

  it("adr-0253 o04 reads a person partition's answer without a list as offering nothing", () => {
    setRuntimeSnapshot({
      target: { id: "member-host", kind: "companion", platform: "web", hostKind: "cloud" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: [], grants: [], personPartition: true },
    })
    publishOfferedHostStateActions("target-a", undefined)
    expect(hostStateActionOffered("message.enqueue", "target-a")).toBe(false)
    refreshOfferedHostStateActions("target-a", ["message.enqueue"])
    expect(hostStateActionOffered("message.enqueue", "target-a")).toBe(true)
    refreshOfferedHostStateActions("target-a", undefined)
    expect(hostStateActionOffered("message.enqueue", "target-a")).toBe(false)
  })

  it("follows the Host's list for its own target only", () => {
    publishOfferedHostStateActions("target-a", ["session.rename", "message.enqueue"])
    expect(hostStateActionOffered("message.enqueue", "target-a")).toBe(true)
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(false)
    expect(hostStateActionOffered("turn.steer", "target-b")).toBe(true)
    expect(hostStateActionOffered("turn.steer", null)).toBe(true)
  })

  it("keeps the answer until the last installer for a target stops", () => {
    publishOfferedHostStateActions("target-a", ["session.rename"])
    publishOfferedHostStateActions("target-a", ["session.rename"])
    retractOfferedHostStateActions("target-a")
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(false)
    retractOfferedHostStateActions("target-a")
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(true)
    // A stray retract is harmless.
    retractOfferedHostStateActions("target-a")
  })

  it("refreshes an installed answer and notifies only on a change", () => {
    const listener = jest.fn()
    const unsubscribe = subscribeOfferedHostStateActions(listener)
    // No installed sync: a refresh records nothing.
    refreshOfferedHostStateActions("target-a", ["session.rename"])
    expect(listener).not.toHaveBeenCalled()

    publishOfferedHostStateActions("target-a", ["session.rename"])
    expect(listener).toHaveBeenCalledTimes(1)
    const version = offeredHostStateActionsVersion()
    refreshOfferedHostStateActions("target-a", ["session.rename"])
    expect(offeredHostStateActionsVersion()).toBe(version)
    refreshOfferedHostStateActions("target-a", ["session.rename", "turn.steer"])
    expect(listener).toHaveBeenCalledTimes(2)
    expect(hostStateActionOffered("turn.steer", "target-a")).toBe(true)
    unsubscribe()
    retractOfferedHostStateActions("target-a")
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("names the refused kind on its error", () => {
    const error = new HostStateActionNotOfferedError("session.workspace")
    expect(error).toMatchObject({
      code: "host_state_action_not_offered",
      kind: "session.workspace",
    })
    expect(error.message).toBe("host_state_action_not_offered:session.workspace")
  })
})
