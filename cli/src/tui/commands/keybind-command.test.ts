/**
 * @jest-environment node
 */
import { keybindHandler, KEYBIND_COMMANDS } from "./keybind-command"
import type { CommandContext } from "./types"

function ctx(
  args: string,
  keybindings?: Record<string, string>,
  locale?: "en" | "zh-CN"
): CommandContext {
  return {
    args,
    state: { cells: [] },
    config: { keybindings, locale },
    version: "0",
  } as unknown as CommandContext
}

function noticeOf(effect: ReturnType<typeof keybindHandler>): string {
  if (effect.kind !== "notice") throw new Error(`expected a notice, got ${effect.kind}`)
  return effect.message
}

describe("keybindHandler", () => {
  it("opens the action picker with no args", () => {
    const effect = keybindHandler(ctx(""))
    expect(effect.kind).toBe("openOverlay")
    if (effect.kind === "openOverlay" && effect.overlay.kind === "select") {
      expect(effect.overlay.onSelectCommand).toBe("keybind")
      expect(effect.overlay.items.find((i) => i.id === "inspect")?.hint).toBe("Ctrl+G")
    } else {
      throw new Error("expected select overlay")
    }
  })

  it("shows the current binding + instructions for a bare action", () => {
    const effect = keybindHandler(ctx("inspect"))
    expect(effect.kind).toBe("notice")
    if (effect.kind === "notice") {
      expect(effect.message).toContain("Ctrl+G")
      expect(effect.message).toContain("/keybind inspect")
    }
  })

  it("rebinds an action to a valid spec", () => {
    expect(keybindHandler(ctx("inspect ctrl+n"))).toEqual({
      kind: "keybind",
      action: "inspect",
      spec: "ctrl+n",
    })
  })

  it("saves a chord legacy terminals send as another key, with a warning (T25)", () => {
    const effect = keybindHandler(ctx("inspect ctrl+j"))
    expect(effect).toMatchObject({ kind: "keybind", action: "inspect", spec: "ctrl+j" })
    if (effect.kind !== "keybind") throw new Error("expected keybind")
    expect(effect.warning).toBe(
      "Ctrl+J works only in terminals with the kitty keyboard protocol; other terminals send it as Enter."
    )
    const second = keybindHandler(ctx("inspect ctrl+x ctrl+h"))
    expect(second.kind === "keybind" && second.warning).toContain("Backspace")
  })

  it("resets an action with `default`/`reset` (empty spec)", () => {
    expect(keybindHandler(ctx("inspect default"))).toEqual({
      kind: "keybind",
      action: "inspect",
      spec: "",
    })
    expect(keybindHandler(ctx("inspect reset"))).toEqual({
      kind: "keybind",
      action: "inspect",
      spec: "",
    })
  })

  it("rejects an unknown action", () => {
    const effect = keybindHandler(ctx("bogus ctrl+j"))
    expect(effect.kind).toBe("notice")
    if (effect.kind === "notice") expect(effect.message).toContain("Unknown action")
  })

  it("rejects an invalid key spec", () => {
    const effect = keybindHandler(ctx("inspect not-a-key"))
    expect(effect.kind).toBe("notice")
    if (effect.kind === "notice") expect(effect.message).toContain("Invalid key")
  })

  it("refuses a rebind that collides with another action", () => {
    // verboseToggle defaults to Ctrl+O — binding inspect there should be refused.
    const effect = keybindHandler(ctx("inspect ctrl+o"))
    expect(effect.kind).toBe("notice")
    if (effect.kind === "notice") {
      expect(effect.message).toContain("already bound")
      expect(effect.message).toContain("Toggle detail mode")
    }
  })

  it("refuses a single key that leads the Ctrl+X chord family, naming every chord it would hide", () => {
    const effect = keybindHandler(ctx("inspect ctrl+x"))
    expect(effect.kind).toBe("notice")
    if (effect.kind === "notice") {
      expect(effect.message).toContain("Ctrl+X starts the shortcuts for")
      for (const label of [
        "Focus or hide sidebar",
        "Copy your last message",
        "Cycle drag-to-select mode",
      ]) {
        expect(effect.message).toContain(label)
      }
    }
  })

  it("allows rebinding an action onto its own current key", () => {
    expect(keybindHandler(ctx("inspect ctrl+g"))).toEqual({
      kind: "keybind",
      action: "inspect",
      spec: "ctrl+g",
    })
  })

  it("accepts two-step leader sequences and rejects conflicting ones (P30)", () => {
    expect(keybindHandler(ctx("inspect ctrl+x n"))).toEqual({
      kind: "keybind",
      action: "inspect",
      spec: "ctrl+x n",
    })
    const clash = keybindHandler(ctx("inspect ctrl+x ctrl+a"))
    expect(clash.kind).toBe("notice")
  })

  describe("one conflict rule for save, reset and the live table (T25)", () => {
    it("refuses a sequence whose first step another action already owns", () => {
      const message = noticeOf(keybindHandler(ctx("inspect ctrl+f ctrl+b")))
      expect(message).toBe(
        "Ctrl+F is bound to Find in transcript, so Ctrl+F Ctrl+B could never be reached. Pick another key, or change that shortcut first with /keybind find."
      )
    })

    it("refuses Ctrl+C alone and as a step of a sequence", () => {
      for (const spec of ["ctrl+c", "ctrl+x ctrl+c"]) {
        expect(noticeOf(keybindHandler(ctx(`inspect ${spec}`)))).toBe(
          "Ctrl+C is reserved for stopping the turn and exiting, so a shortcut on it could never run. Pick another key."
        )
      }
    })

    it("refuses a reset whose default another action has taken since", () => {
      const moved = { inspect: "ctrl+q", find: "ctrl+g" }
      expect(noticeOf(keybindHandler(ctx("inspect default", moved)))).toBe(
        "Can't restore Inspect tool output to its default Ctrl+G: Ctrl+G is already bound to Find in transcript. Change that shortcut first with /keybind find."
      )
      // A default that would now hide another action's sequence is refused too.
      const leader = { inspect: "ctrl+q", find: "ctrl+g ctrl+n" }
      expect(noticeOf(keybindHandler(ctx("inspect reset", leader)))).toBe(
        "Can't restore Inspect tool output to its default Ctrl+G: Ctrl+G starts the shortcuts for Find in transcript; binding it alone would make them unreachable. Change that shortcut first with /keybind find."
      )
    })

    it("allows a reset whose default is free", () => {
      expect(keybindHandler(ctx("inspect default", { inspect: "ctrl+q" }))).toEqual({
        kind: "keybind",
        action: "inspect",
        spec: "",
      })
    })

    it("explains a saved override the live table ignores", () => {
      const message = noticeOf(keybindHandler(ctx("inspect", { inspect: "ctrl+f ctrl+b" })))
      expect(message).toContain("Inspect tool output = Ctrl+G")
      expect(message).toContain(
        "Your saved Ctrl+F Ctrl+B is not active: Ctrl+F is bound to Find in transcript, so Ctrl+F Ctrl+B could never be reached."
      )
      const clash = noticeOf(
        keybindHandler(ctx("inspect", { inspect: "ctrl+q", verboseToggle: "ctrl+q" }))
      )
      expect(clash).toContain(
        "Your saved Ctrl+Q is not active: it clashes with another saved shortcut."
      )
      expect(noticeOf(keybindHandler(ctx("inspect", { inspect: "ctrl+q" })))).not.toContain(
        "not active"
      )
    })

    it("localizes the conflict messages", () => {
      expect(noticeOf(keybindHandler(ctx("inspect ctrl+o", undefined, "zh-CN")))).toBe(
        "Ctrl+O 已绑定到 Toggle detail mode。请换一个按键，或先用 /keybind verboseToggle 修改那个快捷键。"
      )
      expect(noticeOf(keybindHandler(ctx("bogus", undefined, "zh-CN")))).toContain("未知操作")
      const picker = keybindHandler(ctx("", undefined, "zh-CN"))
      expect(picker.kind === "openOverlay" && picker.overlay.kind === "select").toBe(true)
      if (picker.kind === "openOverlay" && picker.overlay.kind === "select") {
        expect(picker.overlay.title).toBe("重新绑定快捷键")
      }
    })
  })

  it("reflects a current override in the picker hint", () => {
    const effect = keybindHandler(ctx("", { inspect: "ctrl+j" }))
    if (effect.kind === "openOverlay" && effect.overlay.kind === "select") {
      expect(effect.overlay.items.find((i) => i.id === "inspect")?.hint).toBe("Ctrl+J")
    } else {
      throw new Error("expected select overlay")
    }
  })
})

describe("KEYBIND_COMMANDS", () => {
  it("registers /keybind", () => {
    expect(KEYBIND_COMMANDS[0].name).toBe("keybind")
  })
})
