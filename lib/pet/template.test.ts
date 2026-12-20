import type { PromptDefinitionV1 } from "@/lib/prompts/types"
import type { ResolvePromptOptions, ResolvedPrompt } from "@/lib/prompts/resolve"
import {
  buildPetTemplateDraft,
  normalizePetName,
  PET_NAME_MAX_CHARS,
  PET_TEMPLATE_AVATAR_COLOR,
  PET_TEMPLATE_AVATAR_EMOJI,
  PET_TEMPLATE_MEMORY_POLICY,
  PET_TEMPLATE_PERSONA_PROMPT,
} from "./template"

jest.mock("@/lib/prompts/resolve", () => ({ resolvePromptAsync: jest.fn() }))

const COPY = { defaultName: "Pebble", description: "Your desktop pet." }

function fakeResolve(text: (values: Record<string, string | undefined>) => string) {
  return jest.fn(
    async (
      def: PromptDefinitionV1,
      options: ResolvePromptOptions = {}
    ): Promise<ResolvedPrompt> => ({
      text: text({ ...options.values }),
      body: def.defaultBody,
      source: { kind: "default" },
    })
  )
}

describe("the pet template persona prompt", () => {
  it("is an editable account-scoped role in the agents group", () => {
    expect(PET_TEMPLATE_PERSONA_PROMPT).toMatchObject({
      id: "agents.pet.template-persona",
      kind: "role",
      group: "agents",
      operation: "replace-template",
      scopes: ["account"],
      activation: "next-operation",
      consumers: ["lib/pet/template.ts"],
    })
  })

  it("names the pet through its one optional variable", () => {
    expect(PET_TEMPLATE_PERSONA_PROMPT.variables).toEqual([
      { name: "name", required: false, maxChars: PET_NAME_MAX_CHARS },
    ])
    expect(PET_TEMPLATE_PERSONA_PROMPT.defaultBody).toContain("{{name}}")
  })

  it("asks for a warm, brief, conversational companion that remembers", () => {
    const body = PET_TEMPLATE_PERSONA_PROMPT.defaultBody
    expect(body).toMatch(/warm, brief and conversational/)
    expect(body).toMatch(/Remember what they tell you/)
  })
})

describe("normalizePetName", () => {
  it("trims what the person typed", () => {
    expect(normalizePetName("  Mochi  ", "Pebble")).toBe("Mochi")
  })

  it("falls back to the default name when the field is blank", () => {
    expect(normalizePetName("   ", "Pebble")).toBe("Pebble")
  })

  it("bounds a long name", () => {
    const name = normalizePetName("x".repeat(PET_NAME_MAX_CHARS + 20), "Pebble")
    expect(name).toHaveLength(PET_NAME_MAX_CHARS)
  })
})

describe("buildPetTemplateDraft", () => {
  it("builds a warm, memory-learning agent named by the person", async () => {
    const resolve = fakeResolve((values) => `You are ${values.name}.`)
    const draft = await buildPetTemplateDraft(" Mochi ", COPY, resolve)
    expect(draft).toEqual({
      name: "Mochi",
      description: "Your desktop pet.",
      systemPrompt: "You are Mochi.",
      avatarColor: PET_TEMPLATE_AVATAR_COLOR,
      avatarEmoji: PET_TEMPLATE_AVATAR_EMOJI,
      memoryPolicy: PET_TEMPLATE_MEMORY_POLICY,
    })
    expect(resolve).toHaveBeenCalledWith(PET_TEMPLATE_PERSONA_PROMPT, {
      values: { name: "Mochi" },
    })
  })

  it("uses the default name in both the agent and its persona when none is typed", async () => {
    const resolve = fakeResolve((values) => `You are ${values.name}.`)
    const draft = await buildPetTemplateDraft("", COPY, resolve)
    expect(draft.name).toBe("Pebble")
    expect(draft.systemPrompt).toBe("You are Pebble.")
  })

  it("turns memory learning on with every operation allowed", () => {
    expect(PET_TEMPLATE_MEMORY_POLICY.autoLearn).toBe(true)
    expect(PET_TEMPLATE_MEMORY_POLICY.operations).toEqual({
      recall: true,
      create: true,
      update: true,
      forget: true,
    })
  })
})
