import { DEFAULT_TRAY_DISPLAY, DEFAULT_TRAY_ITEMS } from "./defaults"
import { NATIVE_TRAY_ACTIONS } from "./native-actions"

describe("DEFAULT_TRAY_ITEMS", () => {
  it("matches the locked layout shape from the system-tray plan", () => {
    const ids = DEFAULT_TRAY_ITEMS.map((it) => ("id" in it ? it.id : `(sep)`))
    expect(ids).toEqual([
      "tray.status",
      "tray.sep-0",
      "tray.show",
      "tray.panel-toggle",
      "tray.pet-toggle",
      "tray.pet-disable-click-through",
      "tray.pet-dnd",
      "tray.island-toggle",
      "tray.new-chat",
      "tray.quick-goal",
      "tray.sep-1",
      "tray.usage",
      "tray.all-commands",
      "tray.sep-2",
      "tray.autostart",
      "tray.settings",
      "tray.open-logs",
      "tray.automation-kill",
      "tray.sep-3",
      "tray.about",
      "tray.sep-4",
      "tray.quit",
    ])
  })

  it("references only valid native action ids", () => {
    // Read from the shared table rather than a second hand-maintained copy:
    // `native-actions.ts` is itself pinned against the Rust whitelist, so an
    // action added there can never silently drift out of sync here.
    const validNatives = new Set<string>(NATIVE_TRAY_ACTIONS)
    for (const item of DEFAULT_TRAY_ITEMS) {
      if (item.kind !== "action") continue
      if (item.payload.kind === "native") {
        expect(validNatives.has(item.payload.action)).toBe(true)
      }
    }
  })

  it("contains a single all-commands placeholder ready for the builder to expand", () => {
    const allCmd = DEFAULT_TRAY_ITEMS.find(
      (it) => it.kind === "submenu" && it.id === "tray.all-commands"
    )
    expect(allCmd).toBeDefined()
    if (allCmd && allCmd.kind === "submenu") {
      expect(allCmd.items).toEqual([])
    }
  })

  it("contains an empty usage placeholder for the builder to expand", () => {
    const usage = DEFAULT_TRAY_ITEMS.find((it) => it.kind === "submenu" && it.id === "tray.usage")
    expect(usage).toBeDefined()
    if (usage && usage.kind === "submenu") {
      expect(usage.items).toEqual([])
      expect(usage.label).toBe("tray.usage.title")
    }
  })

  it("ships conservative display defaults — menu on, glanceable surfaces off", () => {
    expect(DEFAULT_TRAY_DISPLAY).toEqual({
      showUsageInMenu: true,
      showUsageInTooltip: false,
      taskbarUsageMode: "off",
      usageAccountKey: null,
      usageRefreshMinutes: 15,
      iconColor: "#000000",
      usageMetric: "quota",
      usagePeriod: "today",
      usageScope: "cognia",
      titleFields: [
        { kind: "usage", period: "1d", metric: "tokens" },
        { kind: "running" },
        { kind: "awaiting" },
      ],
    })
  })

  it("defaults the spend surfaces to the behaviour that existed before them", () => {
    // Quota is what a configured taskbar readout already showed, and the
    // Cognia scope is the one that performs no filesystem scanning. An upgrade
    // must not change a single number the user was already looking at, nor
    // start reading other tools' transcripts without being asked.
    expect(DEFAULT_TRAY_DISPLAY.usageMetric).toBe("quota")
    expect(DEFAULT_TRAY_DISPLAY.usageScope).toBe("cognia")
  })

  it("includes the desktop-pet toggle and click-through recovery entries", () => {
    const toggle = DEFAULT_TRAY_ITEMS.find(
      (it) => it.kind === "action" && it.id === "tray.pet-toggle"
    )
    const recover = DEFAULT_TRAY_ITEMS.find(
      (it) => it.kind === "action" && it.id === "tray.pet-disable-click-through"
    )
    // The toggle runs the one summon path (ADR-0058 D9) rather than a native
    // opener that ignored the saved geometry, and has no `when`: summoning has
    // to stay reachable while the pet is switched off.
    expect(toggle).toMatchObject({
      label: "tray.petToggle",
      payload: { kind: "command", commandId: "pet.toggle-window" },
    })
    expect((toggle as { when?: string }).when).toBeUndefined()
    expect(recover).toMatchObject({
      label: "tray.petClickThroughOff",
      payload: { kind: "native", action: "pet-disable-click-through" },
    })
    // The recovery item is unconditional (no `when` gate) so it's always reachable.
    expect((recover as { when?: string }).when).toBeUndefined()
  })

  it("offers the pet's do not disturb as one checkable toggle, gated on pet.enabled", () => {
    const dnd = DEFAULT_TRAY_ITEMS.find((it) => it.kind === "action" && it.id === "tray.pet-dnd")
    // The same command the figure's menu and the shortcut sheet run
    // (ADR-0273 §9); the builder resolves the tick from the snapshot.
    expect(dnd).toMatchObject({
      label: "tray.petDnd",
      checked: false,
      when: "pet.enabled",
      payload: { kind: "command", commandId: "pet.toggle-dnd" },
    })
    // The nurture submenu is gone with the nurture game.
    expect(DEFAULT_TRAY_ITEMS.some((it) => "id" in it && it.id === "tray.pet")).toBe(false)
  })

  it("attaches the documented accelerators to the built-in shortcut ids", () => {
    const accelMap: Record<string, string | undefined> = {}
    for (const item of DEFAULT_TRAY_ITEMS) {
      if (item.kind === "action") accelMap[item.id] = item.accelerator
    }
    expect(accelMap["tray.show"]).toBe("Ctrl+Shift+Space")
    expect(accelMap["tray.open-logs"]).toBe("Ctrl+Shift+L")
    expect(accelMap["tray.automation-kill"]).toBe("Ctrl+Alt+K")
  })
})
