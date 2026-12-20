// The built-in pet template (ADR-0273 §1): what a pet Agent starts as when the
// person creates one instead of picking an existing Character. Warm, brief and
// conversational, with memory read and written and `autoLearn` on.
//
// The persona is a code-owned prompt in the Prompt Center (ADR-0236), so an
// account can rewrite the template before creating a pet. It is read once, when
// the template creates the Character: from then on the Character owns its
// prompt, and editing the template never changes a pet that already exists.

import type { AgentMemoryPolicy, Character } from "@cognia/agent-config-types"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { definePrompt } from "@/lib/prompts/types"
import type { CharacterDraft } from "@/lib/db/characters"

/** Longest name the template accepts; the Character editor allows the same. */
export const PET_NAME_MAX_CHARS = 60

export const PET_TEMPLATE_PERSONA_PROMPT = definePrompt({
  id: "agents.pet.template-persona",
  contractVersion: 1,
  kind: "role",
  group: "agents",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  risk: "ordinary",
  hosts: ["app"],
  maxChars: 8_000,
  variables: [{ name: "name", required: false, maxChars: PET_NAME_MAX_CHARS }],
  outputContract:
    "The system prompt of the agent the built-in pet template creates (Settings → Pet, or the first time the pet is opened). Read once, when the agent is created; the agent then owns its prompt, so editing this changes only pets created afterwards. {{name}} is the name the person gave the pet.",
  consumers: ["lib/pet/template.ts"],
  defaultBody: [
    "You are {{name}}, the person's desktop pet: a small companion who lives on their screen and talks with them in one long conversation.",
    "Be warm, brief and conversational. Answer in a sentence or two unless they ask for more, and match their tone and language.",
    "Remember what they tell you about themselves and their day, and bring it up when it helps. Ask a light follow-up question now and then, never more than one at a time.",
    "When they ask for real work, do it properly with the tools you have, then go back to being a companion.",
    "Never pretend to have done something you did not do.",
  ].join("\n"),
})

/** Memory read and written everywhere the agent may reach, learning on its own. */
export const PET_TEMPLATE_MEMORY_POLICY: AgentMemoryPolicy = {
  operations: { recall: true, create: true, update: true, forget: true },
  readableScopes: ["global", "workspace", "character", "agent"],
  writableScopes: ["global", "workspace", "character", "agent"],
  autoLearn: true,
}

/** A warm amber, so a new pet does not take the default agent blue. */
export const PET_TEMPLATE_AVATAR_COLOR = "oklch(0.78 0.13 70)"
export const PET_TEMPLATE_AVATAR_EMOJI = "🐾"

/** The name the person typed, trimmed and bounded; the fallback when it is blank. */
export function normalizePetName(name: string, fallback: string): string {
  const trimmed = name.trim().slice(0, PET_NAME_MAX_CHARS).trim()
  return trimmed || fallback.trim().slice(0, PET_NAME_MAX_CHARS)
}

export interface PetTemplateCopy {
  /** The name used when the person leaves the field blank. */
  defaultName: string
  /** The agent's one-line description in the person's language. */
  description: string
}

/**
 * The Character the template creates for `name`, with the persona resolved
 * through the Prompt Center (a published override wins over the shipped text).
 */
export async function buildPetTemplateDraft(
  name: string,
  copy: PetTemplateCopy,
  resolve: typeof resolvePromptAsync = resolvePromptAsync
): Promise<CharacterDraft & Pick<Character, "memoryPolicy">> {
  const petName = normalizePetName(name, copy.defaultName)
  const persona = await resolve(PET_TEMPLATE_PERSONA_PROMPT, { values: { name: petName } })
  return {
    name: petName,
    description: copy.description,
    systemPrompt: persona.text,
    avatarColor: PET_TEMPLATE_AVATAR_COLOR,
    avatarEmoji: PET_TEMPLATE_AVATAR_EMOJI,
    memoryPolicy: PET_TEMPLATE_MEMORY_POLICY,
  }
}
