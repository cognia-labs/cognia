import {
  buildPetManifestEntries,
  PET_SHOW_TOOL_NAME,
  PET_TOOL_NAMES,
  runPetBuiltinTool,
  toolFamily,
  type PetToolDeps,
} from "./agent-tools"

function deps(overrides: Partial<PetToolDeps> = {}): PetToolDeps {
  return {
    openFigure: jest.fn().mockResolvedValue(true),
    openSettings: jest.fn().mockReturnValue(true),
    availability: () => ({ available: true }),
    ...overrides,
  }
}

describe("pet tool manifest", () => {
  it("offers only pet_show now that the nurture tools are gone (ADR-0273 §3)", () => {
    expect(PET_TOOL_NAMES).toEqual(["pet_show"])
    const [entry] = buildPetManifestEntries()
    expect(entry.name).toBe(PET_SHOW_TOOL_NAME)
    expect(entry.jsonSchema).toMatchObject({
      properties: {
        target: { enum: ["figure", "settings"] },
        pane: { enum: ["pet", "appearance", "windows", "pushes", "dnd"] },
      },
    })
  })

  it("is surfaced only on the desktop with the pet tools switched on", () => {
    const on = { selfInvokeTools: { pet: true } }
    expect(toolFamily.surface({ host: "desktop", settings: on } as never)).toEqual({
      tools: buildPetManifestEntries(),
    })
    expect(toolFamily.surface({ host: "web", settings: on } as never)).toBeNull()
    expect(toolFamily.surface({ host: "desktop", settings: {} } as never)).toBeNull()
  })
})

describe("pet_show", () => {
  it("raises the figure by default", async () => {
    const d = deps()
    await expect(runPetBuiltinTool("pet_show", {}, d)).resolves.toEqual({
      ok: true,
      target: "figure",
      opened: true,
    })
    expect(d.openFigure).toHaveBeenCalledTimes(1)
  })

  it("summons a switched-off pet and says it switched it on", async () => {
    const d = deps({ availability: () => ({ available: false, reason: "disabled" }) })
    await expect(runPetBuiltinTool("pet_show", { target: "figure" }, d)).resolves.toEqual({
      ok: true,
      target: "figure",
      opened: true,
      switchedOn: true,
    })
  })

  it("reports a figure window that would not open", async () => {
    const d = deps({ openFigure: jest.fn().mockResolvedValue(false) })
    await expect(runPetBuiltinTool("pet_show", {}, d)).resolves.toMatchObject({
      ok: false,
      code: "figure_unavailable",
    })
  })

  it("opens Settings → Pet on a pane", async () => {
    const d = deps()
    await expect(
      runPetBuiltinTool("pet_show", { target: "settings", pane: "dnd" }, d)
    ).resolves.toEqual({ ok: true, target: "settings", opened: true, pane: "dnd" })
    expect(d.openSettings).toHaveBeenCalledWith("dnd")
  })

  it("does not open settings for a switched-off pet: only a summon switches it on", async () => {
    const d = deps({ availability: () => ({ available: false, reason: "disabled" }) })
    await expect(runPetBuiltinTool("pet_show", { target: "settings" }, d)).resolves.toMatchObject({
      ok: false,
      code: "pet_disabled",
    })
    expect(d.openSettings).not.toHaveBeenCalled()
  })

  it("refuses on a host that cannot run the pet", async () => {
    const d = deps({ availability: () => ({ available: false, reason: "unsupported-host" }) })
    await expect(runPetBuiltinTool("pet_show", {}, d)).resolves.toMatchObject({
      ok: false,
      code: "pet_unavailable_here",
    })
    expect(d.openFigure).not.toHaveBeenCalled()
  })

  it("reports a missing shell to open Settings in", async () => {
    const d = deps({ openSettings: jest.fn().mockReturnValue(false) })
    await expect(runPetBuiltinTool("pet_show", { target: "settings" }, d)).resolves.toMatchObject({
      ok: false,
      code: "pet_unavailable_here",
    })
  })

  it("rejects an unknown target or pane, including the old console places", async () => {
    await expect(
      runPetBuiltinTool("pet_show", { target: "overlay" }, deps())
    ).resolves.toMatchObject({ ok: false, code: "invalid_arguments" })
    await expect(
      runPetBuiltinTool("pet_show", { target: "settings", pane: "shop" }, deps())
    ).resolves.toMatchObject({ ok: false, code: "invalid_arguments" })
  })

  it("answers a removed nurture tool as unknown and never throws", async () => {
    await expect(runPetBuiltinTool("pet_care", { action: "feed" }, deps())).resolves.toMatchObject({
      ok: false,
      code: "invalid_arguments",
    })
    const d = deps({ openFigure: jest.fn().mockRejectedValue(new Error("boom")) })
    await expect(runPetBuiltinTool("pet_show", {}, d)).resolves.toMatchObject({
      ok: false,
      error: "boom",
    })
  })
})
