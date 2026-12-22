import { dispatchPetSubcommand, parsePetArgs, type PetCommandDeps } from "./slash-command"
import type { PetState } from "@cognia/plugin-contract/types/pet/index"

const NOW = Date.UTC(2026, 11, 20, 9, 0)
const HOUR = 3_600_000

function state(patch: Partial<PetState> = {}): PetState {
  return {
    id: "pet",
    pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
    watchList: [],
    declinedTopics: [],
    deliveryLedger: { day: "", counts: {} },
    stoppedSources: [],
    characterId: null,
    conversationId: null,
    dndUntil: null,
    updatedAt: 0,
    ...patch,
  }
}

/** A desktop main window with the pet on and recording seams. */
function desktop(overrides: Partial<PetCommandDeps> = {}): Required<PetCommandDeps> {
  return {
    availability: () => ({ available: true }),
    status: jest.fn().mockResolvedValue({ figureVisible: true, state: state() }),
    show: jest.fn().mockResolvedValue(true),
    setDnd: jest.fn(async (ms: number | null) => ({
      ok: true as const,
      dndUntil: ms === null ? null : NOW + ms,
    })),
    ...overrides,
  } as Required<PetCommandDeps>
}

describe("parsePetArgs", () => {
  it("defaults to status and knows show and dnd", () => {
    expect(parsePetArgs("")).toEqual({ sub: "status" })
    expect(parsePetArgs(" Status ")).toEqual({ sub: "status" })
    expect(parsePetArgs("show")).toEqual({ sub: "show" })
  })

  it("reads do-not-disturb lengths from the presets, default one hour", () => {
    expect(parsePetArgs("dnd")).toEqual({ sub: "dnd", durationMs: HOUR })
    expect(parsePetArgs("dnd 30m")).toEqual({ sub: "dnd", durationMs: HOUR / 2 })
    expect(parsePetArgs("dnd 4h")).toEqual({ sub: "dnd", durationMs: 4 * HOUR })
    expect(parsePetArgs("dnd off")).toEqual({ sub: "dnd", durationMs: null })
    expect(parsePetArgs("dnd 3d")).toMatchObject({ error: expect.stringContaining("3d") })
  })

  it("refuses the nurture actions that no longer exist (ADR-0273 §3)", () => {
    for (const removed of ["feed", "play", "pet", "sleep", "clean", "treat"]) {
      expect(parsePetArgs(removed)).toMatchObject({ error: expect.stringContaining(removed) })
    }
  })
})

describe("dispatchPetSubcommand", () => {
  it("reports the pet, its figure and do not disturb", async () => {
    const deps = desktop({
      status: jest.fn().mockResolvedValue({
        figureVisible: false,
        state: state({ dndUntil: NOW + HOUR }),
      }),
    })
    const { system } = await dispatchPetSubcommand("", NOW, deps)
    expect(system).toContain("**Pet**: on")
    expect(system).toContain("**Figure**: hidden")
    expect(system).toMatch(/\*\*Do not disturb\*\*: on until/)
  })

  it("reads an expired do not disturb as off", async () => {
    const deps = desktop({
      status: jest.fn().mockResolvedValue({ figureVisible: true, state: state({ dndUntil: NOW }) }),
    })
    expect((await dispatchPetSubcommand("status", NOW, deps)).system).toContain(
      "**Do not disturb**: off"
    )
  })

  it("shows a switched-off pet's status with the way back", async () => {
    const deps = desktop({ availability: () => ({ available: false, reason: "disabled" }) })
    const { system } = await dispatchPetSubcommand("status", NOW, deps)
    expect(system).toContain("switched off")
    expect(system).toContain("/pet show")
  })

  it("summons the figure, saying when that switched the pet on", async () => {
    expect((await dispatchPetSubcommand("show", NOW, desktop())).system).toContain("Here it is")
    const off = desktop({ availability: () => ({ available: false, reason: "disabled" }) })
    expect((await dispatchPetSubcommand("show", NOW, off)).system).toContain("Switched the pet on")
    const broken = desktop({ show: jest.fn().mockResolvedValue(false) })
    expect((await dispatchPetSubcommand("show", NOW, broken)).system).toContain(
      "could not be opened"
    )
  })

  it("starts and ends do not disturb, even while the pet is switched off", async () => {
    const deps = desktop({ availability: () => ({ available: false, reason: "disabled" }) })
    expect((await dispatchPetSubcommand("dnd 2h", NOW, deps)).system).toContain(
      "Do not disturb until"
    )
    expect(deps.setDnd).toHaveBeenLastCalledWith(2 * HOUR)
    expect((await dispatchPetSubcommand("dnd off", NOW, deps)).system).toContain("is off")
    expect(deps.setDnd).toHaveBeenLastCalledWith(null)
  })

  it("passes a refused length back as usage", async () => {
    const deps = desktop({
      setDnd: jest.fn().mockResolvedValue({ ok: false, reason: "invalid-duration" }),
    })
    expect((await dispatchPetSubcommand("dnd", NOW, deps)).system).toContain("Usage")
  })

  it("answers a host that cannot run the pet before touching anything", async () => {
    const deps = desktop({ availability: () => ({ available: false, reason: "unsupported-host" }) })
    expect((await dispatchPetSubcommand("dnd", NOW, deps)).system).toContain("desktop app")
    expect(deps.setDnd).not.toHaveBeenCalled()
    const secondary = desktop({
      availability: () => ({ available: false, reason: "secondary-window" }),
    })
    expect((await dispatchPetSubcommand("show", NOW, secondary)).system).toContain("main Cognia")
    expect(secondary.show).not.toHaveBeenCalled()
  })

  it("answers a parse error without asking for availability", async () => {
    const availability = jest.fn()
    const deps = desktop({ availability })
    expect((await dispatchPetSubcommand("feed", NOW, deps)).system).toContain("Unknown subcommand")
    expect(availability).not.toHaveBeenCalled()
  })
})
