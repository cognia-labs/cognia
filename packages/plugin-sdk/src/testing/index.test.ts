import { PLUGIN_API_NAMESPACE_CONTRACTS } from "../contracts/catalog"
import { createTestPluginContext, createTestPluginMesh } from "./index"

describe("createTestPluginContext", () => {
  it("mounts every namespace and method the contract catalog lists", () => {
    const { ctx } = createTestPluginContext()
    const surface = ctx as unknown as Record<string, unknown>
    const missing = PLUGIN_API_NAMESPACE_CONTRACTS.flatMap((namespace) =>
      namespace.methods
        .filter((method) => {
          const target = method.name
            .split(".")
            .reduce<unknown>(
              (holder, segment) => (holder as Record<string, unknown> | undefined)?.[segment],
              surface[namespace.id]
            )
          return typeof target !== "function"
        })
        .map((method) => method.id)
    )
    expect(missing).toEqual([])
  })

  it("records calls and hands registrations a disposer", () => {
    const { ctx, callsTo } = createTestPluginContext({ pluginId: "acme" })
    const dispose = ctx.agent.registerTool({
      name: "acme_echo",
      definition: { name: "acme_echo", description: "Echo", parametersSchema: {} },
      execute: async () => ({ ok: true }),
    })
    expect(typeof dispose).toBe("function")
    expect(callsTo("agent.registerTool")).toHaveLength(1)
    expect(ctx.pluginId).toBe("acme")
  })

  it("interpolates i18n params and reports the chosen locale", () => {
    const { ctx } = createTestPluginContext({ locale: "zh-CN" })
    expect(ctx.i18n.t("card.title {city}", { city: "Oslo" })).toBe("card.title Oslo")
    expect(ctx.i18n.getCurrentLocale()).toBe("zh-CN")
  })

  it("keeps storage and secrets in memory", async () => {
    const { ctx } = createTestPluginContext()
    await ctx.storage.set("buffer", [1, 2])
    await expect(ctx.storage.get("buffer")).resolves.toEqual([1, 2])
    await ctx.secrets.store("token", "s3cret")
    await expect(ctx.secrets.get("token")).resolves.toBe("s3cret")
  })

  it("reports the requested shell through capabilities", () => {
    expect(createTestPluginContext({ platform: "mobile" }).ctx.capabilities).toMatchObject({
      tauri: false,
      mobile: true,
      platform: "mobile",
    })
  })

  it("merges overrides per namespace and runs lifecycle disposers on dispose", async () => {
    const readText = jest.fn(async () => "copied")
    const test = createTestPluginContext({ overrides: { clipboard: { readText } } })
    await expect(test.ctx.clipboard.readText()).resolves.toBe("copied")
    expect(typeof test.ctx.clipboard.writeText).toBe("function")

    const order: string[] = []
    test.ctx.lifecycle.onDispose(() => void order.push("first"))
    test.ctx.lifecycle.onDispose(() => void order.push("second"))
    await test.dispose()
    expect(order).toEqual(["second", "first"])
    expect(test.ctx.lifecycle.signal.aborted).toBe(true)
  })
})

describe("createTestPluginMesh", () => {
  it("connects multiple plugins across library RPC, streams, modules, services, commands, and extension points", async () => {
    const mesh = createTestPluginMesh()
    const provider = mesh.addPlugin({ pluginId: "fmt-lib" })
    const consumer = mesh.addPlugin({ pluginId: "writer" })

    provider.ctx.events.ipc!.expose({
      upper: (text: unknown) => String(text).toUpperCase(),
    })
    provider.ctx.events.ipc!.exposeStream({
      chars: async function* (args) {
        for (const ch of String(args[0])) yield ch
      },
    })
    mesh.registerLibraryModule("fmt-lib", "helpers", () => ({
      exports: { trim: (v: string) => v.trim() },
    }))
    const unregisterService = mesh.registerService("text.formatter", "fmt-lib", "1.0.0")

    provider.ctx.commands.registerSlashCommand({
      id: "format",
      handler: (args) => ({ message: args.toUpperCase() }),
    })
    const extPoint = provider.ctx.extensions.defineExtensionPoint<{ ext: string }>("formats")
    consumer.ctx.extensions.contributeToExtensionPoint("fmt-lib.formats", { ext: ".md" })

    const svcClient = consumer.ctx.services.createClient<{ upper: (s: string) => Promise<string> }>(
      "text.formatter"
    )
    await expect(svcClient.upper("hello")).resolves.toBe("HELLO")

    const chunks: string[] = []
    for await (const ch of consumer.ctx.services.callStream<string>("text.formatter", "chars", [
      "ab",
    ])) {
      chunks.push(ch)
    }
    expect(chunks).toEqual(["a", "b"])

    const helpers = await consumer.ctx.services.importModule<{ trim: (v: string) => string }>(
      "text.formatter",
      "helpers"
    )
    expect(helpers.trim("  hi  ")).toBe("hi")

    await expect(consumer.ctx.commands.executeCommand("fmt-lib.format", "ok")).resolves.toEqual({
      message: "OK",
    })
    expect(extPoint.getContributions().map((c) => c.value.ext)).toEqual([".md"])

    unregisterService()
    await expect(consumer.ctx.services.tryCall("text.formatter", "upper", ["x"])).resolves.toEqual({
      available: false,
    })
    await mesh.disposeAll()
  })
})
