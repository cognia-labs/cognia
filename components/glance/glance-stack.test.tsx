/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

import { DEFAULT_GLANCE_PANEL_SETTINGS } from "@/lib/glance/presets"
import { GLANCE_SNAPSHOT_VERSION, type GlanceSnapshotV1 } from "@/lib/glance/snapshot"
import type { GlanceEntryId, GlanceLayoutEntry } from "@cognia/plugin-contract/types/glance/layout"

import { GlanceProvider, type GlanceContextValue, type GlanceModuleOrigin } from "./glance-context"
import { DEFAULT_GLANCE_RENDERERS, GlanceStack, type GlanceModuleRenderer } from "./glance-stack"

function makeSnapshot(plugins?: GlanceSnapshotV1["plugins"]): GlanceSnapshotV1 {
  return {
    version: GLANCE_SNAPSHOT_VERSION,
    epoch: 1,
    revision: 1,
    generatedAt: 1_000,
    config: DEFAULT_GLANCE_PANEL_SETTINGS,
    workspace: null,
    when: {} as GlanceSnapshotV1["when"],
    actions: [],
    // Every slice is null so each default module renders its loading line.
    fleet: null,
    usage: null,
    quota: null,
    agenda: null,
    activity: null,
    recents: null,
    plugins,
  }
}

function renderStack(
  entries: readonly GlanceLayoutEntry[],
  renderers?: Parameters<typeof GlanceStack>[0]["renderers"],
  originOf?: (id: GlanceEntryId) => GlanceModuleOrigin | null,
  plugins?: GlanceSnapshotV1["plugins"]
) {
  const value: GlanceContextValue = {
    snapshot: makeSnapshot(plugins),
    platform: "desktop",
    width: "standard",
    now: 5_000,
    send: jest.fn(async () => null),
    route: jest.fn(),
    originOf,
  }
  return render(
    <GlanceProvider value={value}>
      <GlanceStack entries={entries} renderers={renderers} />
    </GlanceProvider>
  )
}

function renderedModuleIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-glance-module]")).map(
    (el) => el.getAttribute("data-glance-module") as string
  )
}

describe("GlanceStack", () => {
  it("has a default renderer for every module except quick", () => {
    expect(Object.keys(DEFAULT_GLANCE_RENDERERS).sort()).toEqual(
      ["activity", "agenda", "fleet", "quota", "recents", "start", "usage"].sort()
    )
    expect(DEFAULT_GLANCE_RENDERERS.quick).toBeUndefined()
  })

  it("renders the visible entries in layout order", () => {
    const { container } = renderStack([
      { id: "usage", size: "compact", hidden: false },
      { id: "fleet", size: "compact", hidden: false },
      { id: "recents", size: "compact", hidden: false },
    ])
    expect(screen.getByTestId("glance-stack")).toBeInTheDocument()
    expect(renderedModuleIds(container)).toEqual(["usage", "fleet", "recents"])
  })

  it("skips hidden entries", () => {
    const { container } = renderStack([
      { id: "fleet", size: "compact", hidden: false },
      { id: "usage", size: "compact", hidden: true },
      { id: "recents", size: "compact", hidden: false },
    ])
    expect(renderedModuleIds(container)).toEqual(["fleet", "recents"])
  })

  it("skips a module that has no renderer (quick without a host renderer)", () => {
    const { container } = renderStack([
      { id: "quick", size: "standard", hidden: false },
      { id: "fleet", size: "compact", hidden: false },
    ])
    expect(renderedModuleIds(container)).toEqual(["fleet"])
  })

  it("renders nothing inside an empty stack", () => {
    renderStack([])
    expect(screen.getByTestId("glance-stack")).toBeEmptyDOMElement()
  })

  it("lets a host renderer supply a module the defaults lack", () => {
    const Quick: GlanceModuleRenderer = ({ size }) => (
      <div data-testid="quick">{`quick:${size}`}</div>
    )
    const { container } = renderStack(
      [
        { id: "fleet", size: "compact", hidden: false },
        { id: "quick", size: "standard", hidden: false },
      ],
      { quick: Quick }
    )
    expect(screen.getByTestId("quick")).toHaveTextContent("quick:standard")
    expect(renderedModuleIds(container)).toEqual(["fleet"])
  })

  it("lets a host renderer override a default module", () => {
    const Custom: GlanceModuleRenderer = () => <div data-testid="custom-fleet" />
    const { container } = renderStack([{ id: "fleet", size: "compact", hidden: false }], {
      fleet: Custom,
    })
    expect(screen.getByTestId("custom-fleet")).toBeInTheDocument()
    expect(renderedModuleIds(container)).toEqual([])
  })

  it("passes the effective size, degrading an unsupported size", () => {
    const seen: Record<string, string> = {}
    const Spy =
      (id: string): GlanceModuleRenderer =>
      ({ size }) => {
        seen[id] = size
        return null
      }
    renderStack(
      [
        { id: "recents", size: "expanded", hidden: false },
        { id: "fleet", size: "expanded", hidden: false },
        { id: "agenda", size: "compact", hidden: false },
      ],
      { recents: Spy("recents"), fleet: Spy("fleet"), agenda: Spy("agenda") }
    )
    // recents tops out at standard; fleet supports expanded; agenda keeps compact.
    expect(seen).toEqual({ recents: "standard", fleet: "expanded", agenda: "compact" })
  })

  describe("origins on a paired phone", () => {
    const ENTRIES: GlanceLayoutEntry[] = [
      { id: "fleet", size: "compact", hidden: false },
      { id: "usage", size: "compact", hidden: false },
      { id: "recents", size: "compact", hidden: false },
    ]

    it("says an unavailable module is unavailable in place of the module", () => {
      const Usage: GlanceModuleRenderer = () => <div data-testid="usage-module" />
      const { container } = renderStack(ENTRIES, { usage: Usage }, (id) =>
        id === "usage" ? { kind: "unavailable", reason: "host-unsupported" } : null
      )
      expect(screen.queryByTestId("usage-module")).not.toBeInTheDocument()
      const unavailable = container.querySelector("[data-glance-unavailable]")
      expect(unavailable).toHaveAttribute("data-glance-module", "usage")
      expect(unavailable).toHaveTextContent("Your desktop doesn't share this.")
      // Order is kept: the placeholder sits where the module would.
      expect(renderedModuleIds(container)).toEqual(["fleet", "usage", "recents"])
    })

    it("still renders a module received from the host", () => {
      const Usage: GlanceModuleRenderer = ({ size }) => <div data-testid="usage-module">{size}</div>
      const { container } = renderStack(ENTRIES, { usage: Usage }, (id) =>
        id === "usage" ? { kind: "host", host: "MacBook", at: 1_000, live: true } : null
      )
      expect(screen.getByTestId("usage-module")).toHaveTextContent("compact")
      expect(container.querySelector("[data-glance-unavailable]")).toBeNull()
    })

    it("does not render a placeholder for a hidden unavailable module", () => {
      const { container } = renderStack(
        [{ id: "usage", size: "compact", hidden: true }],
        undefined,
        () => ({ kind: "unavailable", reason: "host-offline" })
      )
      expect(container.querySelector("[data-glance-unavailable]")).toBeNull()
    })
  })

  describe("plugin entries", () => {
    const PLUGINS: GlanceSnapshotV1["plugins"] = {
      updatedAt: 1_000,
      catalog: [
        {
          id: "plugin:com.ci:status",
          pluginId: "com.ci",
          title: "Build status",
          icon: null,
          sizes: ["compact"],
          platforms: ["desktop", "mobile"],
        },
      ],
      modules: { "plugin:com.ci:status": { updatedAt: 1_000, data: { summary: "green" } } },
    }

    it("renders a plugin module from the catalogue at a size it declares", () => {
      const { container } = renderStack(
        [
          { id: "fleet", size: "compact", hidden: false },
          { id: "plugin:com.ci:status", size: "expanded", hidden: false },
        ],
        undefined,
        undefined,
        PLUGINS
      )
      expect(renderedModuleIds(container)).toEqual(["fleet", "plugin:com.ci:status"])
      // `expanded` degrades to the only declared size: one line.
      expect(screen.getByTestId("glance-plugin-summary-plugin:com.ci:status")).toHaveTextContent(
        "green"
      )
    })

    it("skips an entry whose plugin is off", () => {
      const { container } = renderStack(
        [{ id: "plugin:com.gone:x", size: "standard", hidden: false }],
        undefined,
        undefined,
        PLUGINS
      )
      expect(renderedModuleIds(container)).toEqual([])
    })

    it("says in place when a paired phone's desktop cannot supply it", () => {
      const { container } = renderStack(
        [{ id: "plugin:com.ci:status", size: "compact", hidden: false }],
        undefined,
        () => ({ kind: "unavailable", reason: "host-offline" }),
        null
      )
      expect(renderedModuleIds(container)).toEqual(["plugin:com.ci:status"])
      expect(container.querySelector("[data-glance-unavailable]")).toHaveTextContent(
        "Plugin module"
      )
    })
  })
})

describe("GlanceStack variants", () => {
  function renderVariant(variant: "list" | "cards" | undefined, renderers?: GlanceStackRenderers) {
    const value: GlanceContextValue = {
      snapshot: makeSnapshot(),
      platform: "mobile",
      width: "standard",
      now: 5_000,
      send: jest.fn(async () => null),
      route: jest.fn(),
    }
    return render(
      <GlanceProvider value={value}>
        <GlanceStack
          entries={[
            { id: "usage", size: "compact", hidden: false },
            { id: "quick", size: "standard", hidden: false },
            { id: "recents", size: "compact", hidden: false },
          ]}
          renderers={renderers}
          variant={variant}
        />
      </GlanceProvider>
    )
  }

  it("is a hairline-divided list by default, with no card wrappers", () => {
    const { container } = renderVariant(undefined, {
      quick: () => <div data-glance-module="quick" />,
    })
    const stack = screen.getByTestId("glance-stack")
    expect(stack).toHaveAttribute("data-variant", "list")
    expect(stack).toHaveClass("divide-y")
    expect(container.querySelector("[data-slot=glance-card]")).toBeNull()
  })

  it("puts each module on a card of its own, in layout order", () => {
    renderVariant("cards", { quick: () => <div data-glance-module="quick" /> })
    const stack = screen.getByTestId("glance-stack")
    expect(stack).toHaveAttribute("data-variant", "cards")
    expect(stack).not.toHaveClass("divide-y")
    const cards = Array.from(stack.children)
    expect(cards.map((card) => card.getAttribute("data-slot"))).toEqual([
      "glance-card",
      "glance-card",
      "glance-card",
    ])
    expect(cards.map((card) => renderedModuleIds(card as HTMLElement)[0])).toEqual([
      "usage",
      "quick",
      "recents",
    ])
  })

  it("hides the card of a module that renders nothing", () => {
    renderVariant("cards", { quick: () => null })
    const cards = screen.getByTestId("glance-stack").querySelectorAll("[data-slot=glance-card]")
    expect(cards).toHaveLength(3)
    // jsdom cannot evaluate `:empty`; the class is the contract.
    expect(cards[1]).toBeEmptyDOMElement()
    expect(cards[1]).toHaveClass("empty:hidden")
  })
})

describe("GlanceStack grid", () => {
  function renderGrid(
    entries: readonly GlanceLayoutEntry[],
    plugins?: GlanceSnapshotV1["plugins"]
  ) {
    const value: GlanceContextValue = {
      snapshot: makeSnapshot(plugins),
      platform: "desktop",
      width: "standard",
      now: 5_000,
      send: jest.fn(async () => null),
      route: jest.fn(),
    }
    return render(
      <GlanceProvider value={value}>
        <GlanceStack entries={entries} variant="grid" className="mt-4" />
      </GlanceProvider>
    )
  }

  it("lays the cards in a grid that reflows with its own width", () => {
    renderGrid([
      { id: "fleet", size: "standard", hidden: false },
      { id: "usage", size: "expanded", hidden: false },
    ])
    const stack = screen.getByTestId("glance-stack")
    expect(stack).toHaveAttribute("data-variant", "grid")
    // The container query reads the stack's own width, not the window's.
    expect(stack).toHaveClass("@container", "mt-4")
    const grid = stack.firstElementChild as HTMLElement
    expect(grid).toHaveClass("grid", "grid-cols-1", "@lg:grid-cols-2", "grid-flow-row-dense")
  })

  it("spans an expanded module over both columns and keeps the others to one", () => {
    renderGrid([
      { id: "fleet", size: "compact", hidden: false },
      { id: "recents", size: "standard", hidden: false },
      { id: "usage", size: "expanded", hidden: false },
    ])
    const cards = Array.from(
      screen.getByTestId("glance-stack").querySelectorAll<HTMLElement>("[data-slot=glance-card]")
    )
    expect(cards.map((card) => card.dataset.glanceEntry)).toEqual(["fleet", "recents", "usage"])
    expect(cards.map((card) => card.classList.contains("@lg:col-span-2"))).toEqual([
      false,
      false,
      true,
    ])
  })

  it("spans by the size the module renders, not the one stored", () => {
    // Agenda tops out at standard: a stored expanded one takes one column.
    renderGrid([{ id: "agenda", size: "expanded", hidden: false }])
    const card = screen.getByTestId("glance-stack").querySelector("[data-slot=glance-card]")
    expect(card).not.toHaveClass("@lg:col-span-2")
  })

  it("spans a plugin module by the size its module declares", () => {
    renderGrid(
      [
        { id: "plugin:acme:wide", size: "expanded", hidden: false },
        { id: "plugin:acme:narrow", size: "expanded", hidden: false },
      ],
      {
        updatedAt: 1_000,
        catalog: [
          {
            id: "plugin:acme:wide",
            pluginId: "acme",
            title: "Wide",
            icon: null,
            sizes: ["standard", "expanded"],
            platforms: ["desktop"],
          },
          {
            id: "plugin:acme:narrow",
            pluginId: "acme",
            title: "Narrow",
            icon: null,
            sizes: ["compact"],
            platforms: ["desktop"],
          },
        ],
        modules: {},
      }
    )
    const cards = screen
      .getByTestId("glance-stack")
      .querySelectorAll<HTMLElement>("[data-slot=glance-card]")
    expect(cards[0]).toHaveClass("@lg:col-span-2")
    expect(cards[1]).not.toHaveClass("@lg:col-span-2")
  })

  it("lets a card take focus without joining the tab order", () => {
    renderGrid([{ id: "fleet", size: "standard", hidden: false }])
    const card = screen
      .getByTestId("glance-stack")
      .querySelector<HTMLElement>("[data-glance-entry=fleet]")
    expect(card).toHaveAttribute("tabindex", "-1")
    card?.focus()
    expect(card).toHaveFocus()
  })

  it("skips hidden entries and a plugin whose module is off", () => {
    renderGrid([
      { id: "fleet", size: "standard", hidden: true },
      { id: "plugin:acme:gone", size: "standard", hidden: false },
      { id: "recents", size: "standard", hidden: false },
    ])
    const cards = screen
      .getByTestId("glance-stack")
      .querySelectorAll<HTMLElement>("[data-slot=glance-card]")
    expect(Array.from(cards).map((card) => card.dataset.glanceEntry)).toEqual(["recents"])
  })

  it("does not name entries or take focus in the other variants", () => {
    const value: GlanceContextValue = {
      snapshot: makeSnapshot(),
      platform: "mobile",
      width: "standard",
      now: 5_000,
      send: jest.fn(async () => null),
      route: jest.fn(),
    }
    render(
      <GlanceProvider value={value}>
        <GlanceStack entries={[{ id: "fleet", size: "standard", hidden: false }]} variant="cards" />
      </GlanceProvider>
    )
    const card = screen.getByTestId("glance-stack").querySelector("[data-slot=glance-card]")
    expect(card).not.toHaveAttribute("data-glance-entry")
    expect(card).not.toHaveAttribute("tabindex")
  })
})

type GlanceStackRenderers = Parameters<typeof GlanceStack>[0]["renderers"]
