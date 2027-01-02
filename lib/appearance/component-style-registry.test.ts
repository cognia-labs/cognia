import {
  COMPONENT_STYLE_BY_KEY,
  COMPONENT_STYLE_GROUPS,
  COMPONENT_STYLE_REGISTRY,
  restingOption,
} from "./component-style-registry"

describe("COMPONENT_STYLE_REGISTRY", () => {
  it("lists every component once, in a group the page shows", () => {
    const keys = COMPONENT_STYLE_REGISTRY.map((entry) => entry.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const entry of COMPONENT_STYLE_REGISTRY) {
      expect(COMPONENT_STYLE_GROUPS).toContain(entry.group)
      expect(COMPONENT_STYLE_BY_KEY[entry.key]).toBe(entry)
    }
  })

  it.each(COMPONENT_STYLE_REGISTRY.map((entry) => [entry.key, entry] as const))(
    "%s can back every option it offers",
    (_, entry) => {
      const { axes, choices = [] } = entry
      // Something to change, and a place to change it.
      expect(axes.length + choices.length).toBeGreaterThan(0)
      expect(entry.selectors.length).toBeGreaterThan(0)
      if (axes.includes("fill")) {
        expect(Boolean(entry.fillTokens?.length || entry.paintsFill)).toBe(true)
      }
      if (axes.includes("border")) expect(entry.border).toBeDefined()
      if (axes.includes("elevation")) expect(entry.shadow).toBeDefined()
      // A page's table has square corners and the one in an answer does not.
      if (axes.includes("radiusScale") && entry.key !== "table") {
        expect(entry.restingRadius).toBeDefined()
      }
      if (axes.includes("scrim")) expect(entry.parts?.overlay).toBeDefined()
      const named = [
        ...(entry.paddingParts ?? []),
        ...(entry.sizeParts ?? []),
        ...Object.keys(entry.radiusParts ?? {}),
      ].filter((name) => name !== "&")
      for (const name of named) expect(Object.keys(entry.parts ?? {})).toContain(name)
    }
  )

  it("leaves the resting option of every choice without rules, and only that one", () => {
    for (const { key, choices = [] } of COMPONENT_STYLE_REGISTRY) {
      for (const choice of choices) {
        const resting = restingOption(choice)
        expect(choice.options.map(({ id }) => id)).toContain(resting)
        // The toaster places toasts itself, so that choice has no rules at all.
        if (key === "toast" && choice.id === "position") continue
        const withoutRules = choice.options.filter(({ css }) => !css).map(({ id }) => id)
        expect([key, choice.id, withoutRules]).toEqual([key, choice.id, [resting]])
      }
    }
  })
})
