import { PLUGIN_RESOURCE_EFFECTS } from "./resource-effects"
import { PLUGIN_API_NAMESPACE_CONTRACTS } from "@cognia/plugin-contract/contracts/catalog"

describe("PLUGIN_RESOURCE_EFFECTS", () => {
  it("declares current handle-producing ctx methods explicitly", () => {
    expect(PLUGIN_RESOURCE_EFFECTS).toMatchObject({
      "ctx.webview.create": { kind: "returned-handle", disposeMethod: "dispose" },
      "ctx.modal.openModal": { kind: "returned-handle", disposeMethod: "close" },
      "ctx.modal.openById": { kind: "returned-handle", disposeMethod: "close" },
      "ctx.window.create": { kind: "returned-handle", disposeMethod: "close" },
    })
  })

  it("DRIFT-2: pins corrected host-owned and returned-disposer classifications", () => {
    const hostOwnedMethods = [
      "ctx.a2ui.registerComponent",
      "ctx.a2ui.registerTemplate",
      "ctx.i18n.registerTranslations",
      "ctx.theme.registerCustomTheme",
      "ctx.agent.context.registerProvider",
      "ctx.agent.guardrails.register",
      "ctx.agent.registerMcpServerPreset",
      "ctx.agent.registerNativeAnthropicTool",
      "ctx.agent.registerSkill",
      "ctx.media.filters.register",
      "ctx.media.effects.register",
      "ctx.media.transitions.register",
      "ctx.media.utils.registerCatalogAsset",
      "ctx.events.ipc.expose",
    ]
    for (const id of hostOwnedMethods) {
      expect(PLUGIN_RESOURCE_EFFECTS[id as keyof typeof PLUGIN_RESOURCE_EFFECTS]).toEqual({
        kind: "host-owned",
      })
    }
    expect(PLUGIN_RESOURCE_EFFECTS["ctx.theme.applyScopedColors"]).toEqual({
      kind: "returned-disposer",
    })
  })

  it("DRIFT-1/3 & PLAT: verifies calibrated permissions, cancellable flags, and active P0 enforcement", () => {
    const byId = Object.fromEntries(PLUGIN_API_NAMESPACE_CONTRACTS.map((n) => [n.id, n]))
    const methodOf = (ns: string, id: string) => byId[ns].methods.find((m) => m.id === id)!

    // DRIFT-1: canvas, editor, git aligned with implementation
    expect(methodOf("canvas", "canvas.insertText").requiredPermissions).toEqual(["canvas:write"])
    expect(methodOf("canvas", "canvas.executePython").requiredPermissions).toEqual(["canvas:run"])
    expect(methodOf("canvas", "canvas.createCollaborationSession").requiredPermissions).toEqual([
      "canvas:collaborate",
    ])
    expect(methodOf("editor", "editor.notify").requiredPermissions).toEqual(["editor:write"])
    expect(methodOf("editor", "editor.showDiff").requiredPermissions).toEqual(["editor:write"])
    expect(methodOf("editor", "editor.runInTerminal").requiredPermissions).toEqual([
      "terminal:write",
    ])
    expect(methodOf("git", "git.onStatusChange").requiredPermissions).toEqual(["git:read"])
    expect(methodOf("git", "git.fileHistory").requiredPermissions).toEqual(["git:read"])

    // DRIFT-3: cancellable flags match real AbortSignal support
    expect(methodOf("sandbox", "sandbox.execute").cancellable).toBe(true)
    expect(methodOf("media", "media.video.export").cancellable).toBe(true)

    // PLAT: honest platform declarations
    expect(byId.window.platforms).toEqual(["desktop"])
    expect(byId.git.platforms).toEqual(["desktop"])
    expect(byId.terminal.platforms).toEqual(["desktop"])
    expect(byId.automation.platforms).toEqual(["desktop"])
    expect(byId.companion.platforms).toEqual(["desktop"])
    expect(byId.perf.platforms).toEqual(["desktop"])
    expect(methodOf("media", "media.video.export").platforms).toEqual(["desktop"])
    expect(methodOf("ocr", "ocr.extractFile").platforms).toEqual(["desktop"])
    expect(methodOf("canvas", "canvas.executePython").platforms).toEqual(["desktop"])

    // P0 enforcement flipped to active
    for (const id of [
      "window",
      "chat",
      "resources",
      "a2ui",
      "theme",
      "share",
      "canvas",
      "fs",
      "db",
    ]) {
      expect(byId[id].enforcement).toBe("active")
    }
  })
})
