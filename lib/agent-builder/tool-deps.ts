/**
 * The host side of the Agent Builder's tools (ADR-0220): where the catalogs
 * come from and how a patch is written. Resolved lazily by the
 * `agent-builder` module's tool family; the send path reads the catalogs to
 * render the per-turn draft section.
 */

import type {
  AgentBuilderSessionState,
  AppSettings,
  Character,
  ChatSession,
} from "@cognia/agent-config-types"
import { providerOfChoice } from "@/lib/ai/app-default-model"
import { getDb } from "@/lib/db/schema"
import { listSkills } from "@/lib/db/skills"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { listKnowledgeBases } from "@/lib/db/knowledge-bases"
import { listSkillEntries } from "@/lib/plugin/registries/skill-registry"
import { selectPluginSkills } from "@/hooks/skills/use-plugin-skills"
import { getSettings } from "@/lib/db/settings"
import { collectModelOptions, resolveDerivedDefault } from "@/lib/ai/model-options"
import {
  getProviderAvailability,
  providerAvailabilityContext,
} from "@/lib/ai/provider-availability"
import {
  applyDraftPatch,
  draftModelId,
  type DraftCatalogs,
  type DraftModel,
  type DraftPatch,
  type DraftPatchResult,
} from "./draft-ops"
import { createAgentFromBuilder, writeBuilderDraft } from "./builder-session"

/** What the builder tools (`lib/agent-builder/agent-tools.ts`) run against. */
export interface AgentBuilderToolDeps {
  getSession: (id: string) => Promise<ChatSession | undefined>
  catalogs: () => Promise<DraftCatalogs>
  writeDraft: (
    sessionId: string,
    patch: DraftPatch,
    catalogs: DraftCatalogs
  ) => Promise<{
    state: AgentBuilderSessionState
    changed: string[]
    rejected: Array<{ field: string; reason: string }>
  }>
  createAgent: (sessionId: string) => Promise<Character>
}

/** What the model picker offers for an agent: aliases, then the models that can run here. */
function draftModels(settings: AppSettings): DraftModel[] {
  const ready = new Map<string, boolean>()
  const isReady = (providerId: string) => {
    let answer = ready.get(providerId)
    if (answer === undefined) {
      answer = getProviderAvailability(providerId, settings).status !== "needs_setup"
      ready.set(providerId, answer)
    }
    return answer
  }
  return [
    ...(settings.modelMappings ?? [])
      .filter(({ enabled }) => enabled !== false)
      .map(({ alias }) => ({ id: alias, name: alias, model: alias })),
    ...collectModelOptions(settings.providerSettings, settings.customProviders)
      .filter(({ disabled, providerId }) => !disabled && isReady(providerId))
      .map(({ providerId, providerName, modelId, modelName }) => ({
        id: draftModelId({ model: modelId, providerId }),
        name: `${modelName} (${providerName})`,
        model: modelId,
        providerId,
      })),
  ]
}

export function resolveAgentBuilderToolDeps(): AgentBuilderToolDeps {
  return {
    getSession: (id) => getDb().sessions.get(id),
    catalogs: async () => {
      const [skills, mcpServers, knowledgeBases, settings] = await Promise.all([
        listSkills(),
        listMcpServers(),
        listKnowledgeBases(),
        getSettings(),
      ])
      return {
        skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description })),
        pluginSkills: selectPluginSkills(listSkillEntries(), "character").filter(
          (skill) => !skill.unavailable
        ),
        mcpServers: mcpServers.map((m) => ({
          id: m.id,
          name: m.name,
          enabled: m.enabled,
          transport: m.transport,
        })),
        knowledgeBases: knowledgeBases.map((kb) => ({
          id: kb.id,
          name: kb.name,
          description: kb.description,
        })),
        models: draftModels(settings),
        providerOf: (choice) =>
          providerOfChoice(choice, {
            appSettings: settings,
            ...resolveDerivedDefault(providerAvailabilityContext(settings)),
          }),
      }
    },
    writeDraft: async (sessionId, patch, catalogs) => {
      let outcome: DraftPatchResult | undefined
      const state = await writeBuilderDraft(
        sessionId,
        (draft) => {
          outcome = applyDraftPatch(draft, patch, catalogs)
          return outcome.draft
        },
        "agent"
      )
      return { state, changed: outcome?.changed ?? [], rejected: outcome?.rejected ?? [] }
    },
    createAgent: createAgentFromBuilder,
  }
}
