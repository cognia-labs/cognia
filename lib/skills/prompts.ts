/**
 * What the skills kernel member contributes to the prompt catalog (ADR-0250
 * §14 prompt contributions, ADR-0236): the skill editor's AI assistant, its
 * framing, each rewrite intent and the request layout. Each definition stays
 * beside the code that resolves it (`./ai-prompts.ts`).
 */

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import {
  SKILL_AI_INTENT_PROMPTS,
  SKILL_AI_REQUEST_PROMPT,
  SKILL_AI_SYSTEM_PROMPT,
} from "./ai-prompts"

export const prompts: ModulePromptsModule["prompts"] = [
  SKILL_AI_SYSTEM_PROMPT,
  ...Object.values(SKILL_AI_INTENT_PROMPTS),
  SKILL_AI_REQUEST_PROMPT,
]
