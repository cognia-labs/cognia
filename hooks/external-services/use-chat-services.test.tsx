/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { putServiceConnection, updateServiceConnectionStatus } from "@/lib/db/external-services"
import {
  registerExternalServices,
  unregisterExternalServicesByPlugin,
} from "@/lib/external-services/catalog"
import { useChatServices } from "./use-chat-services"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)
afterEach(() => act(() => void unregisterExternalServicesByPlugin("crm")))

const service = (id: string, surfaces: Array<"chat" | "workflow"> = ["chat"]) => ({
  id,
  label: id,
  fallbackPolicy: "never" as const,
  providers: [
    { id: "api", kind: "integration" as const, contributionId: id, priority: 1, surfaces },
  ],
})
const connect = (id: string, serviceId: string, patch: Partial<ServiceConnection> = {}) =>
  putServiceConnection({
    id,
    pluginId: "crm",
    serviceId,
    providerId: "api",
    runtimeTargetId: "local",
    accountLabel: id,
    status: "connected",
    providerFingerprint: "f",
    providerRef: { kind: "integration", accountId: id },
    enabledSurfaces: ["chat"],
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...patch,
  })

it("counts the services that chat can reach now, once each", async () => {
  registerExternalServices("crm", [
    service("deals"),
    service("files"),
    service("calls"),
    service("exports", ["workflow"]),
  ])
  await connect("deals-a", "deals")
  await connect("deals-b", "deals")
  await connect("files-a", "files", { status: "needs-auth" })
  await connect("calls-a", "calls", { enabledSurfaces: ["workflow"] })
  await connect("exports-a", "exports")
  await connect("gone-a", "no-longer-offered")
  const { result } = renderHook(() => useChatServices(true))
  await waitFor(() => expect(result.current).toEqual({ offered: 3, connected: 1 }))

  await act(async () => {
    await updateServiceConnectionStatus("deals-a", "suspended")
    await updateServiceConnectionStatus("deals-b", "suspended")
  })
  await waitFor(() => expect(result.current.connected).toBe(0))
  await act(async () => void (await updateServiceConnectionStatus("deals-b", "resume")))
  await waitFor(() => expect(result.current.connected).toBe(1))

  act(() => void unregisterExternalServicesByPlugin("crm"))
  expect(result.current).toEqual({ offered: 0, connected: 0 })
})
