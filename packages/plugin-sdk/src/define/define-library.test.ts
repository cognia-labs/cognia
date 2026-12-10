import {
  createTypedLibraryClient,
  defineLibraryContract,
  defineLibraryModule,
  defineLibraryModuleSpec,
  defineLibraryRpcMethod,
} from "./define-library"
import { createTestPluginContext } from "../testing"

describe("define-library helpers", () => {
  it("preserves factory and contract declarations with full typing", () => {
    const factory = defineLibraryModule(() => ({
      exports: { format: (x: string) => x.trim() },
      dispose: () => undefined,
    }))
    expect(typeof factory).toBe("function")

    const method = defineLibraryRpcMethod({
      description: "Format text",
      inputSchema: { type: "array", items: [{ type: "string" }] },
      outputSchema: { type: "string" },
      risk: "read",
      requiredPermissions: [],
    })
    const mod = defineLibraryModuleSpec({
      entry: "dist/utils.cjs",
      description: "Utilities",
      risk: "read",
      requiredPermissions: [],
      scope: "shared",
    })
    const contract = defineLibraryContract({ rpc: { format: method }, modules: { utils: mod } })
    expect(contract.rpc?.format).toBe(method)
    expect(contract.modules?.utils).toBe(mod)
  })

  it("delegates createTypedLibraryClient to libraries or services client factory", async () => {
    const { ctx } = createTestPluginContext({
      overrides: {
        libraries: {
          createClient: jest.fn(() => ({ ping: async () => "dep-pong" })),
        },
        services: {
          createClient: jest.fn(() => ({ ping: async () => "svc-pong" })),
        },
      },
    })
    const depClient = createTypedLibraryClient<{ ping: () => Promise<string> }>(
      ctx,
      "dep-lib",
      "dependency"
    )
    const svcClient = createTypedLibraryClient<{ ping: () => Promise<string> }>(
      ctx,
      "fmt.text",
      "service"
    )
    await expect(depClient.ping()).resolves.toBe("dep-pong")
    await expect(svcClient.ping()).resolves.toBe("svc-pong")
  })
})
