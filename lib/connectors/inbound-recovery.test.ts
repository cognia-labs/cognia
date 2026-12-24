const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))

import { onRemoteRecoveryResolved, resolveRemoteRecovery } from "./inbound-recovery"

const job = { id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 123 }

it("sends a decision bound to the revision the person saw", async () => {
  mockCall.mockResolvedValueOnce({ changed: true })
  await expect(resolveRemoteRecovery(job, "retry")).resolves.toEqual({ changed: true })
  expect(mockCall).toHaveBeenCalledWith(
    "connector_inbound_recovery_resolve",
    { id: "job", conversationKey: "room", action: "retry", confirmed: true, updatedAt: 123 },
    { idempotencyKey: expect.any(String) }
  )
})

it("tells every open list to read again, also when the Host refused", async () => {
  const listener = jest.fn()
  const off = onRemoteRecoveryResolved(listener)
  mockCall.mockResolvedValueOnce({ changed: false, reason: "lease-held" })
  await expect(resolveRemoteRecovery(job, "dismiss")).resolves.toEqual({
    changed: false,
    reason: "lease-held",
  })
  expect(listener).toHaveBeenCalledTimes(1)

  mockCall.mockRejectedValueOnce(new Error("offline"))
  await expect(resolveRemoteRecovery(job, "dismiss")).rejects.toThrow("offline")
  expect(listener).toHaveBeenCalledTimes(2)

  off()
  mockCall.mockResolvedValueOnce({ changed: true })
  await resolveRemoteRecovery(job, "continue")
  expect(listener).toHaveBeenCalledTimes(2)
})
