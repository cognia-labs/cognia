// The pet's code-owned prompts (ADR-0236), as its manifest contributes them to
// the prompt catalog (ADR-0250 §14, M3): the sprite hatch, the built-in pet
// template's persona and what the pet says on its own. Each definition stays with the code that resolves it;
// this file only lists them for the Prompt Center and the CLI. The old persona
// and soul prompts went with the nurture game (ADR-0273 §3): the pet speaks as
// its Character, and the template only seeds a new Character's prompt.

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import { HATCH_PET_SPRITE_PROMPT } from "./hatch-prompt"
import { PET_PUSH_PROMPTS } from "./push/prompts"
import { PET_TEMPLATE_PERSONA_PROMPT } from "./template"

export const prompts: ModulePromptsModule["prompts"] = [
  HATCH_PET_SPRITE_PROMPT,
  PET_TEMPLATE_PERSONA_PROMPT,
  ...PET_PUSH_PROMPTS,
]
