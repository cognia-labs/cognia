import type {
  ExternalAgentRuntimeCatalog,
  ExternalAgentRuntimeCatalogEntry,
} from "@cognia/agent-contracts/external-agent-lifecycle"

import { createRuntimeCatalog } from "./catalog"
import { createRuntimeHost, type RuntimeHostDependencies } from "./runtime-host"

const local: ExternalAgentRuntimeCatalogEntry = {
  runtimeId: "example",
  presetIds: ["example"],
  displayName: "Example",
  ownership: "system",
  protocol: "acp",
  transport: "stdio",
  platforms: ["darwin", "linux"],
  systemCommand: "example",
  versionProbe: { args: ["--version"], parser: "semver-anywhere", timeoutMs: 5000 },
  supportedRange: ">=1.0.0",
  certifiedVersions: ["1.0.0"],
  sandbox: { required: true, windowsExceptionEligible: false },
}
const remote: ExternalAgentRuntimeCatalogEntry = {
  ...local,
  runtimeId: "remote-thing",
  presetIds: ["remote-thing"],
  ownership: "remote",
  systemCommand: undefined,
  versionProbe: undefined,
}

function build(overrides: Partial<RuntimeHostDependencies> = {}) {
  return createRuntimeHost({
    catalog: createRuntimeCatalog(
      {
        version: 1,
        runtimes: [local, remote],
        unpinnedLaunchWaivers: { runtimes: {} },
      } as ExternalAgentRuntimeCatalog,
      { presetId: () => undefined, baseCommandName: (command) => command }
    ),
    probeVersion: async () => ({ output: "example 1.0.0", executablePath: "/bin/example" }),
    now: () => new Date("2026-08-22T12:00:00.000Z"),
    ...overrides,
  })
}

it("assesses the version the probe reads", async () => {
  await expect(build().inspect("example")).resolves.toMatchObject({
    runtimeId: "example",
    verdict: "certified",
    detectedVersion: "1.0.0",
    checkedAt: "2026-08-22T12:00:00.000Z",
  })
})

it("reports a missing runtime when the probe finds nothing", async () => {
  await expect(build({ probeVersion: async () => ({}) }).inspect("example")).resolves.toMatchObject(
    { verdict: "missing", blockingCode: "runtime_missing" }
  )
})

it("claims nothing when the version could not be asked for", async () => {
  const result = await build({ probeVersion: async () => null }).inspect("example")
  expect(result.verdict).toBe("not-checked")
  expect(result.blockingCode).toBeUndefined()
})

it("claims neither tested nor missing for a remote runtime", async () => {
  const probeVersion = jest.fn(async () => ({}))
  const result = await build({ probeVersion }).inspect("remote-thing")
  expect(result.verdict).toBe("not-checked")
  expect(probeVersion).not.toHaveBeenCalled()
})

it("refuses a runtime the catalog does not have", async () => {
  await expect(build().inspect("unknown")).rejects.toMatchObject({ code: "runtime_missing" })
})

it.each([
  [{ state: "absent" }, { verdict: "missing", blockingCode: "runtime_missing" }],
  [
    { state: "damaged", version: "0.9.0" },
    { verdict: "unsupported", blockingCode: "integrity_failed", detectedVersion: "0.9.0" },
  ],
  [
    { state: "ready", version: "1.0.0" },
    { verdict: "certified", detectedVersion: "1.0.0" },
  ],
] as const)("takes %j from the runtime's own installer", async (installed, expected) => {
  const probeVersion = jest.fn(async () => ({}))
  const host = build({ probeVersion, managedInstalls: { example: async () => installed } })
  await expect(host.inspect("example")).resolves.toMatchObject(expected)
  expect(probeVersion).not.toHaveBeenCalled()
})

it("does not call a runtime missing when its installer cannot answer", async () => {
  const host = build({
    managedInstalls: {
      example: async () => {
        throw new Error("offline")
      },
    },
  })
  await expect(host.inspect("example")).resolves.toMatchObject({ verdict: "not-checked" })
})
