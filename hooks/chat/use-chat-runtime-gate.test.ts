/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

const platformRef: { current: "web" | "mobile" | "tauri" } = { current: "mobile" }
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => platformRef.current,
}))

import { setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  runtimeAvailabilityMessageKey as sharedAvailabilityKey,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import type { CompanionRuntimeTarget } from "@/lib/runtime/runtime-target"

import { runtimeAvailabilityMessageKey, useChatRuntimeGate } from "./use-chat-runtime-gate"

const companion = {
  id: "host-1",
  kind: "companion",
  platform: "mobile",
  hostKind: "desktop",
} as unknown as CompanionRuntimeTarget

function snapshot(patch: Partial<RuntimeSnapshot>): RuntimeSnapshot {
  return { target: null, vaultState: "unavailable", connectionState: "offline", ...patch }
}

beforeEach(() => {
  platformRef.current = "mobile"
  act(() => setRuntimeSnapshot(snapshot({})))
})

describe("useChatRuntimeGate", () => {
  it.each(["web", "mobile"] as const)(
    "keeps %s direct chat open while a team needs a host",
    (platform) => {
      platformRef.current = platform
      act(() => setRuntimeSnapshot(snapshot({ target: { id: "s", kind: "standalone", platform } })))
      const { result } = renderHook(() => ({
        direct: useChatRuntimeGate(),
        team: useChatRuntimeGate("room_send"),
      }))
      expect(result.current.direct.composerDisabled).toBe(false)
      expect(result.current.team).toMatchObject({
        composerDisabled: true,
        roomMessageKey: "roomRequiresHost",
        recovery: { kind: "route", href: "/pair?mode=add" },
      })
    }
  )

  it("keeps local Tauri room turns open and requires an advertised, granted room on a companion", () => {
    platformRef.current = "tauri"
    const { result } = renderHook(() => useChatRuntimeGate("room_send"))
    expect(result.current.composerDisabled).toBe(false)
    platformRef.current = "web"
    const connect = (operations: string[], grants: string[], online = true) =>
      act(() =>
        setRuntimeSnapshot(
          snapshot({
            target: companion,
            vaultState: "unlocked",
            connectionState: online ? "online" : "offline",
            host: { compatible: true, operations, grants },
          })
        )
      )
    connect(["agent_send"], ["agent.run"])
    expect(result.current).toMatchObject({
      composerDisabled: true,
      roomMessageKey: "roomUnavailable",
      recovery: { kind: "route", href: "/pair?mode=recover&state=incompatible" },
    })
    connect(["room_send"], ["chat.read"])
    expect(result.current.availability).toMatchObject({
      state: "requires-grant",
      requiredGrant: "agent.run",
    })
    connect(["room_send"], ["agent.run"], false)
    expect(result.current.availability.state).toBe("offline")
    connect(["room_send"], ["agent.run"])
    expect(result.current.composerDisabled).toBe(false)
    expect(result.current.recovery.kind).toBe("none")
  })

  it("leaves the composer open on a native execution host", () => {
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.composerDisabled).toBe(false)
    expect(result.current.availability.state).toBe("available")
    expect(result.current.recovery).toEqual({ kind: "none" })
  })

  it("leaves it open in standalone mode, which has a local executor", () => {
    act(() =>
      setRuntimeSnapshot(snapshot({ target: { id: "s", kind: "standalone", platform: "mobile" } }))
    )
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.composerDisabled).toBe(false)
  })

  it("closes it for an unpaired companion and routes the fix to pairing", () => {
    act(() => setRuntimeSnapshot(snapshot({ target: companion, vaultState: "unavailable" })))
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.composerDisabled).toBe(true)
    expect(result.current.availability.state).toBe("requires-pairing")
    expect(result.current.recovery).toEqual({ kind: "route", href: "/pair?mode=add" })
  })

  it("follows the snapshot as the host connection changes", () => {
    act(() =>
      setRuntimeSnapshot(
        snapshot({ target: companion, vaultState: "unlocked", connectionState: "connecting" })
      )
    )
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.availability.state).toBe("offline")
    expect(result.current.connecting).toBe(true)
    act(() =>
      setRuntimeSnapshot(
        snapshot({
          target: companion,
          vaultState: "unlocked",
          connectionState: "online",
          // `agent_send` is gated on `agent.run` (protocol/companion-commands.json).
          host: { compatible: true, operations: ["agent_send"], grants: ["agent.run"] },
        })
      )
    )
    // The composer re-opens the moment a granted host is back.
    expect(result.current.availability.state).toBe("available")
    expect(result.current.composerDisabled).toBe(false)
    expect(result.current.recovery).toEqual({ kind: "none" })
    expect(result.current.connecting).toBe(false)
  })

  it("closes it for a host that never granted chat, and asks for exactly that grant", () => {
    // Paired and online is not enough: without `agent.run` every send is
    // refused by the host, so the composer says so and routes to the grant.
    act(() =>
      setRuntimeSnapshot(
        snapshot({
          target: companion,
          vaultState: "unlocked",
          connectionState: "online",
          host: { compatible: true, operations: ["agent_send"], grants: ["chat.read"] },
        })
      )
    )
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.availability.state).toBe("requires-grant")
    expect(result.current.composerDisabled).toBe(true)
    expect(result.current.recovery).toEqual({
      kind: "route",
      href: "/pair?mode=recover&state=requires-grant&requiredGrant=agent.run",
    })
  })

  it("p6e opens it on a member's person partition, which sends through agent_send", () => {
    // The member's brain declares `agent_send` only while it runs partition
    // chat; the Host's tool surface alone does not open the composer.
    const member = (operations: string[]) =>
      snapshot({
        target: companion,
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations, grants: ["agent.run"], personPartition: true },
      })
    act(() => setRuntimeSnapshot(member(["agent_send"])))
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.availability.state).toBe("available")
    expect(result.current.composerDisabled).toBe(false)
    act(() => setRuntimeSnapshot(member(["claude_sidecar_status"])))
    expect(result.current.availability.state).toBe("read-only")
    expect(result.current.composerDisabled).toBe(true)
  })

  it("routes desktop recovery to local connection settings", () => {
    platformRef.current = "tauri"
    act(() => setRuntimeSnapshot(snapshot({ target: companion, vaultState: "unavailable" })))
    const { result } = renderHook(() => useChatRuntimeGate())
    expect(result.current.recovery).toEqual({ kind: "local-settings", section: "companion" })
  })
})

describe("runtimeAvailabilityMessageKey", () => {
  it("keeps the shared mapping available to existing chat callers", () => {
    expect(runtimeAvailabilityMessageKey).toBe(sharedAvailabilityKey)
  })

  it.each([
    ["requires-pairing", "requiresPairing"],
    ["read-only", "readOnly"],
    ["offline", "offline"],
  ] as const)("%s → %s", (state, key) => {
    expect(runtimeAvailabilityMessageKey(state)).toBe(key)
  })
})
