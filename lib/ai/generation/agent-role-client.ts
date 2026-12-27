import type {
  AgentModelRole,
  AppSettings,
  Character,
  ChatSession,
  UtilityModelConfig,
} from "@cognia/agent-config-types"
import type { LlmClient } from "@/lib/twin/distill/llm"
import { resolveCharacterById } from "@/lib/db/characters"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"

export interface BuildAgentRoleClientArgs {
  role: AgentModelRole
  session: ChatSession | null | undefined
  appSettings: AppSettings | null | undefined
  agent?: Character | null
  override?: UtilityModelConfig
  featureId: string
  /** The call is a step of the conversation's own turn. */
  ownTurn?: boolean
}

/** Resolve a session's Agent before delegating provider/client construction. */
export async function buildAgentRoleLlmClient({
  agent,
  ...args
}: BuildAgentRoleClientArgs): Promise<LlmClient | null> {
  const characterId = args.session?.characterId
  return buildUtilityLlmClient({
    ...args,
    agent:
      agent ??
      (characterId ? await resolveCharacterById(characterId).catch(() => undefined) : undefined),
  })
}
