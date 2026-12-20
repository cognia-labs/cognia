// The pet's code-owned prompts (ADR-0236), as its manifest contributes them to
// the prompt catalog (ADR-0250 §14, M3): the sprite hatch. The definition stays
// with the code that resolves it; this file only lists it for the Prompt
// Center and the CLI. The persona and soul prompts went with the nurture game
// (ADR-0273 §3): the pet speaks as its Character now.

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import { HATCH_PET_SPRITE_PROMPT } from "./hatch-prompt"

export const prompts: ModulePromptsModule["prompts"] = [HATCH_PET_SPRITE_PROMPT]
