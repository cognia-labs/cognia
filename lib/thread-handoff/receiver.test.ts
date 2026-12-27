/** @jest-environment jsdom */
import type { CompanionPlaneHealth } from "@/lib/tauri/transport-companion"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => "mobile",
}))
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectLocalCapabilities: () => ["camera", "thread-handoff-v1"],
}))

import {
  getThreadHandoffReceiver,
  openThreadHandoffReceiver,
  subscribeThreadHandoffReceiver,
} from "./receiver"

function link() {
  let health: CompanionPlaneHealth = { rpc: "unknown", events: "connecting" }
  const planeHandlers = new Set<(next: CompanionPlaneHealth) => void>()
  let offer: ((frame: unknown) => void) | undefined
  const call = jest.fn(async () => ({}))
  return {
    call,
    transport: {
      call,
      subscribe: jest.fn((_event: string, handler: (frame: never) => void) => {
        offer = handler as never
        return () => {
          offer = undefined
        }
      }),
    } as never,
    planes: {
      getPlaneHealth: () => health,
      onPlaneHealthChange: (handler: (next: CompanionPlaneHealth) => void) => {
        planeHandlers.add(handler)
        return () => planeHandlers.delete(handler)
      },
    },
    events(events: CompanionPlaneHealth["events"]) {
      health = { ...health, events }
      for (const handler of [...planeHandlers]) handler(health)
    },
    offer: (frame: unknown) => offer?.(frame),
    isListening: () => offer !== undefined,
    watched: () => planeHandlers.size,
  }
}

it("claims the ability only once offers can arrive, and once per arrival", async () => {
  const host = link()
  const settle = jest.fn(async () => undefined)
  const close = openThreadHandoffReceiver({ ...host, deviceId: "phone-1", settle })
  expect(host.isListening()).toBe(true)
  expect(host.call).not.toHaveBeenCalled()

  host.events("ready")
  expect(host.call).toHaveBeenCalledWith("device_capabilities_report", {
    capabilities: ["camera", "thread-handoff-v1"],
  })
  expect(settle).toHaveBeenCalledTimes(1)
  await Promise.resolve()

  // The same arrival seen again says nothing new; a real return compares notes.
  host.events("ready")
  expect(settle).toHaveBeenCalledTimes(1)
  host.events("connecting")
  host.events("ready")
  expect(settle).toHaveBeenCalledTimes(2)
  expect(host.call).toHaveBeenCalledTimes(1)
  close()
})

it("is one state: the target, its listening and its claim start and stop together", () => {
  const host = link()
  const changes = jest.fn()
  const unsubscribe = subscribeThreadHandoffReceiver(changes)
  const close = openThreadHandoffReceiver({ ...host, deviceId: "phone-1", settle: jest.fn() })
  const receiver = getThreadHandoffReceiver()!
  expect(receiver.deviceId).toBe("phone-1")
  const heard = jest.fn()
  const stop = receiver.onOffer(heard)
  host.offer({ ticket: { ticketId: "a" } })
  expect(heard).toHaveBeenCalledWith({ ticket: { ticketId: "a" } })
  stop()
  host.offer({ ticket: { ticketId: "b" } })
  expect(heard).toHaveBeenCalledTimes(1)

  close()
  expect(getThreadHandoffReceiver()).toBeNull()
  expect(host.isListening()).toBe(false)
  expect(host.watched()).toBe(0)
  expect(changes).toHaveBeenCalledTimes(2)
  unsubscribe()
})

it("does not let an old teardown close a newer receiver", () => {
  const first = openThreadHandoffReceiver({ ...link(), deviceId: "old", settle: jest.fn() })
  const second = openThreadHandoffReceiver({ ...link(), deviceId: "new", settle: jest.fn() })
  first()
  expect(getThreadHandoffReceiver()?.deviceId).toBe("new")
  second()
  expect(getThreadHandoffReceiver()).toBeNull()
})
