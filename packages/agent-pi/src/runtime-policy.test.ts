import type { ProtocolAdapter } from "@cognia/agent-contracts/adapter"
import { PiRpcClientAdapter } from "./rpc-client"
import { piRuntimePolicy } from "./runtime-policy"
it("prefers RPC model ordering and uses the CLI listing only when discovery is unavailable", async () => {
  const adapter = Object.create(PiRpcClientAdapter.prototype)
  adapter.listAgentModelsViaRpc = jest.fn(async () => ({
    currentModelId: "",
    availableModels: [{ modelId: "p/m", name: "Native name" }],
  }))
  adapter.listAgentModels = jest.fn(async () => ({
    status: "ok",
    models: [{ provider: "p", id: "m" }],
  }))
  expect(await piRuntimePolicy.discoverModels!(adapter as ProtocolAdapter)).toMatchObject({
    kind: "session-models",
    models: { availableModels: [{ name: "Native name" }] },
  })
  expect(adapter.listAgentModels).not.toHaveBeenCalled()
  adapter.listAgentModelsViaRpc.mockResolvedValueOnce(null)
  expect(await piRuntimePolicy.discoverModels!(adapter as ProtocolAdapter)).toEqual({
    kind: "catalog",
    models: [{ id: "p/m", name: "p/m" }],
  })
})

it("passes effective permission mode at prompt and resumes exited cached sessions before model switches", async () => {
  expect(piRuntimePolicy.passEffectivePermissionMode).toBe(true)

  const adapter = Object.create(PiRpcClientAdapter.prototype) as PiRpcClientAdapter & {
    needsProcessResume: jest.Mock
    resumeSession: jest.Mock
  }
  const resumed = {
    id: "s1",
    agentId: "pi",
    status: "active" as const,
    createdAt: new Date(),
    lastActivityAt: new Date(),
  }
  adapter.needsProcessResume = jest.fn(() => false)
  adapter.resumeSession = jest.fn(async () => resumed) as never

  expect(
    await piRuntimePolicy.prepareCachedSession!(
      adapter as unknown as ProtocolAdapter,
      { id: "s1", agentId: "pi", status: "active" } as never,
      { cwd: "/w" }
    )
  ).toBeUndefined()
  expect(adapter.resumeSession).not.toHaveBeenCalled()

  adapter.needsProcessResume.mockReturnValueOnce(true)
  expect(
    await piRuntimePolicy.prepareCachedSession!(
      adapter as unknown as ProtocolAdapter,
      { id: "s1", agentId: "pi", status: "error" } as never,
      { cwd: "/w", permissionMode: "plan" }
    )
  ).toBe(resumed)
  expect(adapter.resumeSession).toHaveBeenCalledWith("s1", { cwd: "/w", permissionMode: "plan" })
})
