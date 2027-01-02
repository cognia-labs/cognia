import { PET_SHOW_TOOL_NAME, PET_TOOL_NAMES } from "./agent-tools"
import petModule from "./module"

describe("pet module manifest", () => {
  it("asks for the speech engine only where there is one: dictation is not what makes a pet", () => {
    expect(petModule.requires).toEqual(["speech?"])
  })

  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(petModule).toMatchObject({ id: "pet", kind: "module", stage: "stable" })
    expect(petModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("claims both windows' routes and native commands, the settings section and its own data files", () => {
    expect(petModule.owns).toEqual([
      "app/(window)/pet-overlay/",
      "app/(window)/pet-card/",
      "components/settings/pet/",
      "lib/db/pet.ts",
      "lib/db/pet-media-packs.ts",
      "lib/db/pet-sprite-packs.ts",
      "lib/tauri/pet-window.ts",
      "lib/tauri/pet-card-window.ts",
    ])
  })

  it("claims the skin tables and its state row, and none of the dropped nurture tables", () => {
    expect(petModule.tables).toEqual([
      "petCharacterBindings",
      "petMediaPackFiles",
      "petMediaPacks",
      "petModelFiles",
      "petModels",
      "petSpritePacks",
      "petState",
    ])
    for (const dropped of [
      "petProfile",
      "petActivityLog",
      "petAchievements",
      "petInventory",
      "petConversationV2",
    ]) {
      expect(petModule.tables).not.toContain(dropped)
    }
  })

  it("mirrors nothing to paired devices: their page reads one snapshot instead", () => {
    expect("syncHandlers" in petModule).toBe(false)
  })

  it("contributes the delivery node and what was delivered, and no nurture node", async () => {
    expect((await petModule.workflowNodes.load()).workflowNodeKinds).toEqual(["action.pet.deliver"])
    const { contributions } = await petModule.context.load()
    expect(contributions.map((contribution) => contribution.id)).toEqual(["deliveries"])
  })

  it("has no page or rail destination: its home is its settings section", () => {
    expect("nav" in petModule).toBe(false)
  })

  it("offers its settings links, preferences and do not disturb to the modules that use them", () => {
    expect(petModule.settings).toEqual({ keys: ["petSettings"] })
    expect(petModule.api).toEqual(
      expect.arrayContaining([
        "lib/pet/settings.ts",
        "lib/pet/settings-panes.ts",
        "lib/pet/dnd.ts",
        "lib/pet/access/availability.ts",
      ])
    )
  })

  it("exports none of the window plumbing the platform owns", () => {
    for (const moved of [
      "lib/pet/window-role.ts",
      "lib/pet/reveal.ts",
      "hooks/pet/use-document-visible.ts",
      "lib/pet/remote/idempotency.ts",
    ]) {
      expect(petModule.api).not.toContain(moved)
    }
  })

  it("lists /pet with status, show and dnd, loading the handler only when it runs", async () => {
    const [command] = petModule.slashCommands ?? []
    expect(command).toMatchObject({ name: "pet", category: "system" })
    expect(command?.argumentOptions).toEqual(["status", "show", "dnd"])
    const handler = await command!.load()
    expect(typeof handler.run).toBe("function")
  })

  it("declares only pet_show, which asks before raising the figure", async () => {
    const declare = petModule.tools!.declare
    expect(Object.keys(declare)).toEqual([...PET_TOOL_NAMES])
    expect(declare[PET_SHOW_TOOL_NAME]).toEqual({
      consent: "ask",
      effect: "write",
      cancellable: false,
    })
    expect(petModule.tools?.when).toEqual({ hosts: ["desktop"], selfInvoke: "pet" })
    const { toolFamily } = await petModule.tools!.load()
    expect(typeof toolFamily.surface).toBe("function")
  })
})
