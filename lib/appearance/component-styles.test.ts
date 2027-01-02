import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"
import { COMPONENT_STYLE_BY_KEY, COMPONENT_STYLE_REGISTRY } from "./component-style-registry"
import {
  changedFields,
  clampRadiusScale,
  normalizeComponentStyles,
  readComponentField,
  resetComponents,
  setComponentField,
  spreadComponentChanges,
  takesComponentValue,
} from "./component-styles"

const overlays = COMPONENT_STYLE_REGISTRY.filter((entry) => entry.group === "overlays")

describe("clampRadiusScale", () => {
  it("keeps 0 (square) to 2, at two decimals", () => {
    expect(clampRadiusScale(-1)).toBe(0)
    expect(clampRadiusScale(9)).toBe(2)
    expect(clampRadiusScale(1.333)).toBe(1.33)
  })
})

describe("setComponentField", () => {
  it("sets a shared option and a component's own, and reads them back", () => {
    let styles = setComponentField({}, ["button"], { axis: "radiusScale" }, 1.5)
    styles = setComponentField(styles, ["button"], { choice: "main" }, "soft")
    expect(styles).toEqual({ button: { radiusScale: 1.5, choices: { main: "soft" } } })
    expect(readComponentField(styles.button, { choice: "main" })).toBe("soft")
    expect(changedFields(styles.button)).toEqual([{ choice: "main" }, { axis: "radiusScale" }])
  })

  it("stores nothing for the option a component comes with", () => {
    const soft = setComponentField({}, ["button"], { choice: "main" }, "soft")
    expect(setComponentField(soft, ["button"], { choice: "main" }, "solid")).toEqual({})
    const tight = setComponentField({}, ["card"], { axis: "padding" }, "tight")
    expect(setComponentField(tight, ["card"], { axis: "padding" }, undefined)).toEqual({})
  })

  it("keeps a radius of 1, which is a size of its own and not the absence of one", () => {
    expect(setComponentField({}, ["card"], { axis: "radiusScale" }, 1)).toEqual({
      card: { radiusScale: 1 },
    })
  })

  it("changes only the components that have the option", () => {
    const styles = setComponentField({}, ["button", "popover"], { axis: "elevation" }, "3")
    expect(styles).toEqual({ popover: { elevation: "3" } })
  })

  it("leaves what it was given alone", () => {
    const styles: ComponentStyles = { button: { choices: { main: "soft" } } }
    setComponentField(styles, ["button"], { choice: "main" }, "line")
    expect(styles).toEqual({ button: { choices: { main: "soft" } } })
  })
})

describe("resetComponents", () => {
  it("puts back only the named ones", () => {
    const styles: ComponentStyles = { card: { fill: "muted" }, table: { fill: "muted" } }
    expect(resetComponents(styles, ["card"])).toEqual({ table: { fill: "muted" } })
  })
})

describe("spreadComponentChanges", () => {
  it("gives the others what they can take, and says how many took something", () => {
    const styles: ComponentStyles = {
      dropdownMenu: { border: "thin", choices: { highlight: "primary" } },
    }
    const { styles: next, changed } = spreadComponentChanges(styles, "dropdownMenu", overlays)
    expect(next.popover).toEqual({ border: "thin" })
    expect(next.select).toEqual({ border: "thin", choices: { highlight: "primary" } })
    // A tooltip has neither a border nor rows.
    expect(next.tooltip).toBeUndefined()
    expect(changed).toBe(overlays.length - 2)
  })

  it("does not carry one component's option over to another that means something else by it", () => {
    const { tooltip, toast } = COMPONENT_STYLE_BY_KEY
    expect(takesComponentValue(toast, { choice: "look" }, "paper")).toBe(false)
    expect(takesComponentValue(tooltip, { choice: "look" }, "paper")).toBe(true)
  })
})

describe("normalizeComponentStyles", () => {
  it("drops components that are gone, options a component lacks and values out of range", () => {
    expect(
      normalizeComponentStyles({
        menubar: { elevation: "2" },
        button: { elevation: "2", radiusScale: 9, choices: { main: "soft", size: "huge" } },
        card: { tonality: "default", elevation: "default", fill: "red" },
        dialog: { scrim: "blur", padding: "tight" },
        table: "flat",
      })
    ).toEqual({
      button: { radiusScale: 2, choices: { main: "soft" } },
      dialog: { scrim: "blur", padding: "tight" },
    })
  })

  it("reads anything that is not an object as no change", () => {
    for (const value of [undefined, null, [], "x", 3]) {
      expect(normalizeComponentStyles(value)).toEqual({})
    }
  })
})
