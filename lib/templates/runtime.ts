import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import { useSubagentRuntimeStore } from "@/stores/agent/subagent-runtime-store"
import type { SubAgentTemplate } from "@cognia/plugin-contract/types/agent/sub-agent"
import type { CustomModeConfig } from "@/stores/agent/custom-mode-store"
import {
  createCharacter,
  getCharacter,
  updateCharacter,
  type CharacterDraft,
} from "@/lib/db/characters"
import { createSkill, getSkill, updateSkill, type SkillDraft } from "@/lib/db/skills"
import {
  buildWorkflowRow,
  getWorkflow,
  listWorkflowRuns,
  type WorkflowDraft,
  type WorkflowPatch,
} from "@/lib/db/workflows"
import {
  DexieTemplateRepository,
  listTemplateMigrationJournal,
  putTemplateMigrationJournal,
} from "@/lib/db/template-platform"
import { isPublisherTrusted } from "@/lib/db/trusted-publishers"
import { resolveScopeProjectId } from "@/lib/db/project-scope"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { asRecord } from "@/lib/utils/guards"
import { loadPort } from "@/lib/modules/ports"
import { createAuthoredWorkflow, updateAuthoredWorkflow } from "@/lib/workflow/remote/host-writes"
import { workflowDefinitionPayload } from "@/lib/workflow/remote/definition"
import {
  createFullDomainAdapters,
  resolvedUpdatePayload,
  type FullDomainTemplatePorts,
} from "./adapters"
import { type AgentTeamTemplatePort } from "@/types/modules/ports/squad-templates"
import { templateCatalog, type TemplateCatalog } from "./catalog"
import type { TemplateJson } from "./contracts"
import type { TemplateRepository } from "./repository"
import { TemplateService } from "./service"
import { rollbackTemplateMigration } from "./migration"

export interface TemplateRuntime {
  catalog: TemplateCatalog
  repository: TemplateRepository
  service: TemplateService
}

interface CreateTemplateRuntimeOptions {
  repository: TemplateRepository
  catalog?: TemplateCatalog
  ports: FullDomainTemplatePorts
  isPublisherTrusted?: (publicKey: string) => Promise<boolean>
  /** Overridden in tests; production resolves the active workspace. */
  resolveWorkspaceId?: () => Promise<string | undefined>
}

function json(value: unknown): TemplateJson {
  return JSON.parse(JSON.stringify(value)) as TemplateJson
}

function firstResourceId(resourceIds: Array<{ id: string }>, domain: string): string {
  const id = resourceIds[0]?.id
  if (!id) throw new Error(`${domain} template instance has no resource`)
  return id
}

export function createTemplateRuntime(options: CreateTemplateRuntimeOptions): TemplateRuntime {
  const catalog = options.catalog ?? templateCatalog
  const repository = options.repository
  const service = new TemplateService({
    repository,
    catalog,
    adapters: createFullDomainAdapters(options.ports),
    rollbackMigration: (domain) =>
      rollbackTemplateMigration({
        domain,
        repository,
        journal: {
          list: listTemplateMigrationJournal,
          put: putTemplateMigrationJournal,
        },
      }),
    isPublisherTrusted: options.isPublisherTrusted,
    // Which workspace an instantiation belongs to. `resolveScopeProjectId`
    // never returns null (it falls back to the default workspace), so every
    // new instance is attributable and only pre-v214 rows lack a workspace.
    resolveWorkspaceId: options.resolveWorkspaceId ?? (() => resolveScopeProjectId()),
  })
  return { catalog, repository, service }
}

/**
 * The agent-team side of the platform, through the squads module's
 * `squad-templates` port: squads builds on templates, so templates reaches
 * the agent-team store only through the port. Every call resolves the
 * provider, so a squad template fails plainly when no module provides it.
 */
function squadTemplatesAgentTeam(): AgentTeamTemplatePort {
  const port = async (): Promise<AgentTeamTemplatePort> => {
    const provider = await loadPort("squad-templates")
    if (!provider) throw new Error("No module provides squad templates")
    return provider.agentTeam
  }
  return {
    createTeam: async (input) => (await port()).createTeam(input),
    addTeammate: async (input) => (await port()).addTeammate(input),
    createTask: async (input) => (await port()).createTask(input),
    deleteTeam: async (teamId) => (await port()).deleteTeam(teamId),
    updateTeammate: async (teammateId, patch) => {
      const agentTeam = await port()
      if (!agentTeam.updateTeammate) throw new Error("AgentTeam teammates cannot be updated")
      return agentTeam.updateTeammate(teammateId, patch)
    },
    snapshot: async (resourceIds) => (await port()).snapshot(resourceIds),
    update: async (resourceIds, payload) => {
      const agentTeam = await port()
      if (!agentTeam.update) throw new Error("AgentTeam template instances cannot be updated")
      return agentTeam.update(resourceIds, payload)
    },
    isActive: async (resourceIds) => (await port()).isActive?.(resourceIds) ?? false,
  }
}

function approvalLanguage(source: WorkflowDraft, baseline: WorkflowDraft): string {
  const approvals = source.nodes?.filter((node) => node.type === "action.approval.request") ?? []
  if (approvals.length) {
    const saved = new Map(baseline.nodes?.map((node) => [node.id, node.data.params]))
    for (const node of approvals) {
      const params = node.data.params
      const defaults = asRecord(params?.approvalDefaults)
      if (!defaults) continue
      for (const field of ["title", "message"]) {
        const original = saved.get(node.id)?.[field]
        if (typeof original !== "string" || params[field] !== asRecord(defaults.en)?.[field])
          continue
        const matches = Object.keys(defaults).filter(
          (key) => asRecord(defaults[key])?.[field] === original
        )
        if (matches.length === 1) return matches[0]
      }
    }
  }
  return useSettingsStore.getState().language
}

function applyApprovalDefaults<T extends Pick<WorkflowDraft, "nodes">>(
  draft: T,
  language: string = useSettingsStore.getState().language
): T {
  if (!draft.nodes) return draft
  const nodes = draft.nodes.map((node) => {
    if (node.type !== "action.approval.request" || !node.data.params?.approvalDefaults) return node
    const { approvalDefaults, ...params } = node.data.params
    const defaults = asRecord(approvalDefaults)
    const base = asRecord(defaults?.en)
    const localized = asRecord(defaults?.[language])
    for (const field of ["title", "message"]) {
      const value = localized?.[field]
      if (
        typeof value === "string" &&
        typeof params[field] === "string" &&
        params[field] === base?.[field]
      ) {
        params[field] = value
      }
    }
    return { ...node, data: { ...node.data, params } }
  })
  return { ...draft, nodes }
}

export function createProductionTemplatePorts(): FullDomainTemplatePorts {
  return {
    agentTeam: squadTemplatesAgentTeam(),
    workflow: {
      create: async (payload) => {
        const draft = applyApprovalDefaults(payload as unknown as WorkflowDraft)
        const workflow = await createAuthoredWorkflow(draft)
        return { id: workflow.id }
      },
      snapshot: async (resourceIds) => {
        const workflow = await getWorkflow(firstResourceId(resourceIds, "Workflow"))
        if (!workflow) throw new Error("Workflow no longer exists")
        return json(workflowDefinitionPayload(workflow))
      },
      prepareUpdate(instance, payload) {
        const baseline = instance.baseline as unknown as ReturnType<typeof buildWorkflowRow>
        const source = resolvedUpdatePayload(
          instance.source.snapshot,
          instance
        ) as unknown as WorkflowDraft
        const draft = applyApprovalDefaults(
          payload as unknown as WorkflowDraft,
          approvalLanguage(source, baseline)
        )
        const next = buildWorkflowRow(draft, firstResourceId(instance.resources, "Workflow"))
        return {
          baseline: json(workflowDefinitionPayload(baseline)),
          next: json(workflowDefinitionPayload(next)),
        }
      },
      update: async (resourceIds, payload) => {
        const id = firstResourceId(resourceIds, "Workflow")
        const patch = applyApprovalDefaults(
          Object.fromEntries(
            Object.entries(payload as WorkflowPatch).map(([key, value]) => [
              key,
              value ?? undefined,
            ])
          ) as WorkflowPatch
        )
        const workflow = await updateAuthoredWorkflow(id, patch)
        if (!workflow) throw new Error(`Workflow ${id} no longer exists`)
        return { id }
      },
      isActive: async (resourceIds) => {
        const runs = await listWorkflowRuns({
          workflowId: firstResourceId(resourceIds, "Workflow"),
          limit: 20,
        })
        return runs.some((run) => ["pending", "running", "paused"].includes(run.status))
      },
    },
    subagent: {
      create: (payload) => {
        const template = {
          ...(payload as unknown as Omit<SubAgentTemplate, "id" | "isBuiltIn">),
          id: crypto.randomUUID(),
          isBuiltIn: false,
        }
        useSubagentRuntimeStore.getState().addTemplate(template)
        return { id: template.id }
      },
      snapshot: (resourceIds) => {
        const id = firstResourceId(resourceIds, "Subagent")
        const template = useSubagentRuntimeStore.getState().templates[id]
        if (!template) throw new Error(`Subagent template ${id} no longer exists`)
        return json(template)
      },
      update: (resourceIds, payload) => {
        const id = firstResourceId(resourceIds, "Subagent")
        useSubagentRuntimeStore
          .getState()
          .updateTemplate(id, payload as unknown as Partial<SubAgentTemplate>)
        return { id }
      },
    },
    customMode: {
      create: (payload) => {
        const mode = useCustomModeStore
          .getState()
          .createMode(payload as unknown as Partial<CustomModeConfig>)
        return { id: mode.id }
      },
      snapshot: (resourceIds) => {
        const id = firstResourceId(resourceIds, "Custom Mode")
        const mode = useCustomModeStore.getState().getMode(id)
        if (!mode) throw new Error(`Custom Mode ${id} no longer exists`)
        return json(mode)
      },
      update: (resourceIds, payload) => {
        const id = firstResourceId(resourceIds, "Custom Mode")
        useCustomModeStore
          .getState()
          .updateMode(id, payload as unknown as Partial<CustomModeConfig>)
        return { id }
      },
    },
    character: {
      create: async (payload, bindings) => {
        const draft = payload as unknown as CharacterDraft
        const character = await createCharacter({
          ...draft,
          ...(bindings["character.twin"] ? { twinId: bindings["character.twin"] } : {}),
        })
        return { id: character.id }
      },
      snapshot: async (resourceIds) => {
        const character = await getCharacter(firstResourceId(resourceIds, "Character"))
        if (!character) throw new Error("Character no longer exists")
        return json(character)
      },
      update: async (resourceIds, payload, bindings) => {
        const id = firstResourceId(resourceIds, "Character")
        await updateCharacter(id, {
          ...(payload as unknown as Partial<CharacterDraft>),
          ...(bindings["character.twin"] ? { twinId: bindings["character.twin"] } : {}),
        })
        return { id }
      },
    },
    skill: {
      create: async (payload) => {
        const skill = await createSkill(payload as unknown as SkillDraft)
        return { id: skill.id }
      },
      snapshot: async (resourceIds) => {
        const skill = await getSkill(firstResourceId(resourceIds, "Skill"))
        if (!skill) throw new Error("Skill no longer exists")
        return json(skill)
      },
      update: async (resourceIds, payload) => {
        const id = firstResourceId(resourceIds, "Skill")
        await updateSkill(id, payload as unknown as Partial<SkillDraft>)
        return { id }
      },
    },
  }
}

let productionRuntime: TemplateRuntime | undefined

export function getTemplateRuntime(): TemplateRuntime {
  productionRuntime ??= createTemplateRuntime({
    repository: new DexieTemplateRepository(),
    catalog: templateCatalog,
    ports: createProductionTemplatePorts(),
    isPublisherTrusted,
  })
  return productionRuntime
}

export function resetTemplateRuntimeForTesting(): void {
  productionRuntime = undefined
}
