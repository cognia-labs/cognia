/** @jest-environment jsdom */
/**
 * What both renderer bridges promise, run through each of them: who owns a
 * claim, when the entry module is imported, and what a failure leaves behind.
 */
import { readFileSync } from "node:fs"
import { act, render, screen } from "@testing-library/react"
import { Component, forwardRef, lazy, memo, type ComponentType } from "react"

import {
  clearAllMessagePartRenderers,
  getMessagePartRenderer,
  listMessagePartRenderers,
  registerMessagePartRenderer,
} from "@/lib/plugin/api/message-part-renderers"
import {
  clearAllToolResultRenderers,
  getToolResultRenderer,
  listToolResultRenderers,
  registerToolResultRenderer,
} from "@/lib/plugin/api/tool-result-renderers"
import {
  registerMessageRenderersForPlugin,
  unregisterMessageRenderersForPlugin,
} from "@/lib/plugin/bridge/message-renderer-bridge"
import {
  registerToolRenderersForPlugin,
  unregisterToolRenderersForPlugin,
} from "@/lib/plugin/bridge/tool-renderer-bridge"
import {
  clearPluginPointDiagnostics,
  getPluginPointDiagnostics,
} from "@/lib/plugin/contracts/diagnostics-store"
import { bindPluginCallbacks } from "@/lib/plugin/core/invocation-identity"
import { loggers } from "@/lib/plugin/core/logger"
import { validatePluginManifest } from "@/lib/plugin/core/validation"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import { defineMessageRenderer, defineToolRenderer } from "@cognia/plugin-sdk"

interface Declared {
  key: unknown
  entry?: string
  export?: string
}

const base = { id: "p", name: "P", version: "1.0.0", description: "", type: "frontend" }

const KINDS = [
  {
    capability: "message-renderer",
    declare: (defs: Declared[], importer: never) =>
      registerMessageRenderersForPlugin(
        {
          ...base,
          messageRenderers: defs.map(({ key, entry = "card.js", export: name = "Card" }) => ({
            partType: key,
            entry,
            export: name,
          })),
        } as unknown as PluginManifest,
        "/plugins/p",
        { importer }
      ),
    unregister: unregisterMessageRenderersForPlugin,
    get: getMessagePartRenderer,
    list: () => listMessagePartRenderers().map(({ pluginId, type }) => `${pluginId}:${type}`),
    registerRuntime: registerMessagePartRenderer,
  },
  {
    capability: "tool-renderer",
    declare: (defs: Declared[], importer: never) =>
      registerToolRenderersForPlugin(
        {
          ...base,
          toolRenderers: defs.map(({ key, entry = "card.js", export: name = "Card" }) => ({
            toolName: key,
            entry,
            export: name,
          })),
        } as unknown as PluginManifest,
        "/plugins/p",
        { importer }
      ),
    unregister: unregisterToolRenderersForPlugin,
    get: getToolResultRenderer,
    list: () =>
      listToolResultRenderers().map(({ pluginId, toolName }) => `${pluginId}:${toolName}`),
    registerRuntime: registerToolResultRenderer,
  },
]

const Card = ({ part }: { part: { type: string } }) => <output>{part.type}</output>

function importing(exports: Record<string, unknown> = { Card }) {
  return jest.fn(async (_entry: string) => exports)
}

let logged: jest.SpyInstance

beforeEach(() => {
  logged = jest.spyOn(loggers.manager, "error").mockImplementation(() => {})
})

afterEach(() => {
  clearAllMessagePartRenderers()
  clearAllToolResultRenderers()
  clearPluginPointDiagnostics("p")
  logged.mockRestore()
})

describe.each(KINDS)("$capability contributions", (kind) => {
  const declare = (defs: Declared[], importer: unknown = importing()) =>
    kind.declare(defs, importer as never)

  function draw(key: string) {
    const Renderer = kind.get(key)!.component as ComponentType<{ part: { type: string } }>
    return render(<Renderer part={{ type: key }} />)
  }

  describe("ownership", () => {
    it("keeps what the plugin registered at runtime beside what it declares", async () => {
      kind.registerRuntime("p", "x-runtime", () => null)
      await declare([{ key: "x-declared" }])
      expect(kind.list()).toEqual(["p:x-declared", "p:x-runtime"])
    })

    it("replaces only the earlier declarations when it runs again", async () => {
      const off = kind.registerRuntime("p", "x-runtime", () => null)
      await declare([{ key: "x-kept" }, { key: "x-dropped" }])
      await declare([{ key: "x-kept" }])
      expect(kind.list()).toEqual(["p:x-kept", "p:x-runtime"])
      off()
      expect(kind.list()).toEqual(["p:x-kept"])
      await declare([])
      expect(kind.list()).toEqual([])
    })

    it("drops both on disable and gives the key back to the plugin that still holds it", async () => {
      kind.registerRuntime("other", "x-shared", () => null)
      kind.registerRuntime("p", "x-runtime", () => null)
      await declare([{ key: "x-shared" }])
      expect(kind.get("x-shared")?.pluginId).toBe("p")
      kind.unregister("p")
      expect(kind.list()).toEqual(["other:x-shared"])
    })

    it("leaves nothing of a refused entry, and refuses none of the others with it", async () => {
      await declare([{ key: "x-first" }, { key: "x-second" }])
      const importer = importing()
      const result = await declare(
        [
          { key: "x-first" },
          { key: "x-second", entry: "../outside.js" },
          { key: "  " },
          { key: 1 },
        ],
        importer
      )
      expect(kind.list()).toEqual(["p:x-first"])
      expect(result.registered).toBe(1)
      expect(result.errors.map(({ key }) => key)).toEqual(["x-second", "", ""])
      expect(importer).not.toHaveBeenCalled()
    })
  })

  describe("loading", () => {
    it("imports the entry for the first part it draws and never again", async () => {
      const importer = importing()
      await declare([{ key: "x-used" }, { key: "x-unused", entry: "unused.js" }], importer)
      expect(importer).not.toHaveBeenCalled()

      draw("x-used")
      expect(await screen.findByText("x-used")).toBeInTheDocument()
      draw("x-used")
      expect(await screen.findAllByText("x-used")).toHaveLength(2)
      expect(importer.mock.calls).toEqual([["/plugins/p/card.js"]])
    })

    it("imports nothing for a plugin that is disabled unmatched", async () => {
      const importer = importing()
      await declare([{ key: "x-used" }], importer)
      const stale = kind.get("x-used")!.component as ComponentType<object>
      kind.unregister("p")
      const Stale = stale
      await act(async () => void render(<Stale />))
      expect(importer).not.toHaveBeenCalled()
    })

    it("brings nothing back when the plugin is disabled during the import", async () => {
      let settle!: (exports: Record<string, unknown>) => void
      const importer = jest.fn(
        () => new Promise<Record<string, unknown>>((resolve) => (settle = resolve))
      )
      await declare([{ key: "x-used" }], importer)
      const { container } = draw("x-used")
      kind.unregister("p")
      await act(async () => settle({ Card }))
      expect(kind.list()).toEqual([])
      expect(container).toBeEmptyDOMElement()
      expect(getPluginPointDiagnostics("p")).toEqual([])
    })

    it.each([
      ["rejects", jest.fn(async () => Promise.reject(new Error("offline"))), "offline"],
      ["has no such export", importing({ Other: Card }), "got undefined"],
      ["exports an element", importing({ Card: <Card part={{ type: "x" }} /> }), "a React element"],
    ])("gives the key up and reports once when the import %s", async (_how, importer, message) => {
      kind.registerRuntime("other", "x-used", () => <output>the other plugin</output>)
      importer.mockClear()
      const result = await declare([{ key: "x-used" }, { key: "x-sound" }], importer)
      expect(result).toEqual({ registered: 2, errors: [] })

      const { container, rerender } = draw("x-used")
      const Failed = kind.get("x-used")!.component as ComponentType<object>
      await act(async () => {})
      expect(kind.list()).toEqual(["p:x-sound", "other:x-used"])
      expect(container).toBeEmptyDOMElement()

      // A part that still holds the failed renderer does not import again.
      rerender(<Failed />)
      await act(async () => {})
      expect(importer).toHaveBeenCalledTimes(1)
      expect(result.errors).toHaveLength(1)
      expect(logged).toHaveBeenCalledTimes(1)
      expect(getPluginPointDiagnostics("p")).toEqual([
        expect.objectContaining({
          pointId: `${kind.capability}:x-used`,
          message: expect.stringContaining(message),
        }),
      ])
    })
  })

  class ClassCard extends Component<{ part: { type: string } }> {
    render() {
      return <output>{this.props.part.type}</output>
    }
  }

  it.each([
    ["function", Card],
    ["class", ClassCard],
    ["memo", memo(Card)],
    [
      "forwardRef",
      forwardRef<unknown, Parameters<typeof Card>[0]>(function RefCard(props, _ref) {
        return Card(props)
      }),
    ],
    ["lazy", lazy(async () => ({ default: Card }))],
  ])("draws a %s export as the plugin manager imports it", async (_form, exported) => {
    await declare([{ key: "x-used" }], async () => bindPluginCallbacks("p", { Card: exported }))
    draw("x-used")
    expect(await screen.findByText("x-used")).toBeInTheDocument()
  })
})

describe("the smallest entry an author can write", () => {
  const guide = readFileSync("docs/content/docs/en/plugin-dev/extension-points-v2.mdx", "utf8")
  const documented = (key: string) =>
    JSON.parse(new RegExp(`^\\{ "${key}": .*\\}$`, "m").exec(guide)![0])

  it.each([
    [
      "defineMessageRenderer",
      "messageRenderers",
      defineMessageRenderer({ partType: "x-demo", entry: "card.js", export: "Card" }),
    ],
    [
      "defineToolRenderer",
      "toolRenderers",
      defineToolRenderer({ toolName: "demo_lookup", entry: "card.js", export: "Card" }),
    ],
    ["the guide's messageRenderers example", "messageRenderers", documented("partType")],
    ["the guide's toolRenderers example", "toolRenderers", documented("toolName")],
  ])("%s is valid, loads, draws and unloads", async (_source, field, entry) => {
    const kind = KINDS[field === "messageRenderers" ? 0 : 1]
    const key: string = entry.partType ?? entry.toolName
    const manifest = {
      ...base,
      description: "Draws a card.",
      main: "index.js",
      capabilities: [kind.capability],
      permissions: ["extension:ui"],
      [field]: [entry],
    }
    expect(validatePluginManifest(manifest)).toMatchObject({ valid: true, errors: [] })

    const importer = importing({ [entry.export]: Card })
    const result = await (field === "messageRenderers"
      ? registerMessageRenderersForPlugin(manifest as never, "/plugins/p", { importer })
      : registerToolRenderersForPlugin(manifest as never, "/plugins/p", { importer }))
    expect(result).toEqual({ registered: 1, errors: [] })

    const Renderer = kind.get(key)!.component as ComponentType<{ part: { type: string } }>
    render(<Renderer part={{ type: "drawn" }} />)
    expect(await screen.findByText("drawn")).toBeInTheDocument()

    kind.unregister("p")
    expect(kind.get(key)).toBeUndefined()
  })
})
