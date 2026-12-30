/**
 * Plugin `ctx.agentConfig` API (ADR-0238).
 *
 * The agent configuration a governance plugin audits — instruction files,
 * markdown agent files, Skills, characters, templates, modes, presets,
 * workspace instructions and prompt overrides — read through the Prompt
 * Center's owners (`lib/agent-config/`), never through raw files.
 *
 * Rules this module holds, each pinned by its test:
 *
 *  - **Reads never carry a secret.** Hooks, MCP servers and permission rules
 *    are only reachable as `readFacts`, a structural summary the host builds;
 *    there is no method that returns a settings file, a hook command line or a
 *    server configuration.
 *  - **Text bound for a model is redacted by the host.** `redactForModel`
 *    keeps line numbers so a finding still points at the right line, and says
 *    `null` when the text cannot be made safe to send.
 *  - **Every write is the user's.** `applyEdit` asks the consent broker for
 *    each change, scoped to the surface, and then writes through the owner
 *    with the version that was read, so a change made since is a conflict.
 *  - **Gated** by `agent-config:read` (every read) and `agent-config:write`
 *    (`applyEdit`).
 */

import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { parseResourceKey } from "@/lib/prompts/resources"
import { resolveAgentConfigWorkspace } from "@/lib/agent-config/workspace"
import { computeDiff } from "@/lib/artifacts/diff"
import { AgentConfigEditError, applyAgentConfigEdit } from "@/lib/agent-config/apply"
import { readAgentConfigFacts } from "@/lib/agent-config/facts"
import { readAgentConfigProvenance } from "@/lib/agent-config/provenance"
import { redactForModel } from "@/lib/agent-config/redact"
import { checkAgentConfigReferences } from "@/lib/agent-config/references"
import { listAgentConfigSurfaces, readAgentConfigSurface } from "@/lib/agent-config/surfaces"
import { createPluginSystemLogger } from "@/lib/plugin/core/logger"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginAgentConfigAPI } from "@cognia/plugin-contract/lib/plugin/api/agent-config-api"
export type {
  PluginAgentConfigAPI,
  PluginAgentConfigScope,
} from "@cognia/plugin-contract/lib/plugin/api/agent-config-api"

export type {
  AgentConfigApplyResult as PluginAgentConfigApplyResult,
  AgentConfigEdit as PluginAgentConfigEdit,
  AgentConfigFacts as PluginAgentConfigFacts,
  AgentConfigHookFact as PluginAgentConfigHookFact,
  AgentConfigLineProvenance as PluginAgentConfigLineProvenance,
  AgentConfigMcpServerFact as PluginAgentConfigMcpServerFact,
  AgentConfigPathStatus as PluginAgentConfigPathStatus,
  AgentConfigPermissionFact as PluginAgentConfigPermissionFact,
  AgentConfigReferenceCheck as PluginAgentConfigReferenceCheck,
  AgentConfigReferenceInput as PluginAgentConfigReferenceInput,
  AgentConfigSkillFacts as PluginAgentConfigSkillFacts,
  AgentConfigSurface as PluginAgentConfigSurface,
  AgentConfigSurfaceDocument as PluginAgentConfigSurfaceDocument,
  AgentConfigSurfaceListing as PluginAgentConfigSurfaceListing,
  AgentConfigSurfaceSource as PluginAgentConfigSurfaceSource,
} from "@/lib/agent-config/types"

function ownerTables(key: string) {
  switch (parseResourceKey(key).source) {
    case "skill":
      return ["skills", "skillResources"]
    case "character":
      return ["characters"]
    case "preset":
      return ["promptPresets"]
    default:
      return []
  }
}

/** Longest summary the consent prompt shows. */
export const AGENT_CONFIG_SUMMARY_MAX = 280

export class AgentConfigConsentDeniedError extends Error {
  readonly code = "agent_config_consent_denied"
  constructor(readonly key: string) {
    super(`the change to ${key} was not approved`)
    this.name = "AgentConfigConsentDeniedError"
  }
}

function assertKey(method: string, key: unknown): asserts key is string {
  if (typeof key !== "string" || !key.includes(":")) {
    throw new TypeError(`[agent-config-api] ${method}() takes a surface key`)
  }
}

interface EditConsent {
  pluginId: string
  key: string
  reason: string
  preview: string
  signal?: AbortSignal
}

export interface AgentConfigAPIDeps {
  requestConsent?: (input: EditConsent) => Promise<boolean>
}

async function defaultConsent(input: EditConsent) {
  return getPluginConsentBroker().request(
    {
      pluginId: input.pluginId,
      permission: "agent-config:write",
      // One decision per surface: "always allow this session" for one file never
      // approves writes to another.
      scope: `agent-config-write:${input.key}`,
      reason: input.reason,
    },
    { preview: input.preview, signal: input.signal }
  )
}

export function createAgentConfigAPI(
  pluginId: string,
  deps: AgentConfigAPIDeps = {}
): PluginAgentConfigAPI {
  const logger = createPluginSystemLogger(pluginId)
  const requestConsent = deps.requestConsent ?? defaultConsent
  const api: PluginAgentConfigAPI = {
    listSurfaces: (options = {}) => listAgentConfigSurfaces(options.workspaceId),
    async readSurface(key, options = {}) {
      assertKey("readSurface", key)
      return (await readAgentConfigSurface(key, options.workspaceId)) ?? null
    },
    readFacts: (options = {}) => readAgentConfigFacts(options.workspaceId),
    checkReferences: (input) => checkAgentConfigReferences(input ?? {}),
    async readProvenance(key) {
      assertKey("readProvenance", key)
      return readAgentConfigProvenance(key)
    },
    redactForModel(text) {
      if (typeof text !== "string")
        throw new TypeError("[agent-config-api] redactForModel() takes text")
      return redactForModel(text)
    },
    async applyEdit(edit) {
      if (!edit || typeof edit.text !== "string") {
        throw new TypeError("[agent-config-api] applyEdit() takes { key, text, version, summary }")
      }
      assertKey("applyEdit", edit.key)
      const summary = String(edit.summary ?? "")
        .trim()
        .slice(0, AGENT_CONFIG_SUMMARY_MAX)
      if (!summary)
        throw new TypeError("[agent-config-api] applyEdit() needs a summary to show the user")
      const scope = captureDatabaseScope()
      const proposed = {
        ...edit,
        summary,
        workspaceId: resolveAgentConfigWorkspace(edit.workspaceId).id,
        requiredCopies: edit.requiredCopies?.map(({ key, text }) => ({ key, text })),
      }
      const { signal } = proposed
      signal?.throwIfAborted()
      const current = await readAgentConfigSurface(proposed.key, proposed.workspaceId)
      scope.assertActive()
      signal?.throwIfAborted()
      if (!current) throw new AgentConfigEditError("agent_config_not_found", proposed.key)
      if (
        proposed.version !== current.version ||
        (proposed.expectedText !== undefined && proposed.expectedText !== current.text)
      ) {
        throw new AgentConfigEditError("agent_config_stale", proposed.key)
      }
      if (proposed.requireInPlace && current.readOnlyReason) {
        throw new AgentConfigEditError("agent_config_not_editable", proposed.key)
      }
      const targetKey = current.customKey ?? proposed.key
      let target = current
      if (current.customKey) {
        const custom = await readAgentConfigSurface(targetKey, proposed.workspaceId)
        scope.assertActive()
        signal?.throwIfAborted()
        if (custom?.key !== targetKey)
          throw new AgentConfigEditError("agent_config_stale", targetKey)
        target = custom
      }
      const preview = computeDiff(target.text, proposed.text)
        .filter((line) => line.type !== "unchanged")
        .map((line) =>
          line.type === "removed"
            ? `-${line.oldLineNum} ${line.content}`
            : `+${line.newLineNum} ${line.content}`
        )
        .join("\n")
      const approved = await requestConsent({
        pluginId,
        key: targetKey,
        reason: `${summary}\n${targetKey}`,
        preview,
        signal,
      })
      signal?.throwIfAborted()
      scope.assertActive()
      if (!approved) throw new AgentConfigConsentDeniedError(targetKey)
      const tables = new Set(ownerTables(proposed.key))
      const verify = async (copy: { key: string; text: string }) => {
        const latest = await readAgentConfigSurface(copy.key, proposed.workspaceId)
        signal?.throwIfAborted()
        scope.assertActive()
        if (!latest || latest.key !== copy.key || latest.text !== copy.text) {
          throw new AgentConfigEditError("agent_config_stale", copy.key)
        }
      }
      const localCopies: { key: string; text: string }[] = []
      for (const copy of proposed.requiredCopies ?? []) {
        const stores = ownerTables(copy.key)
        if (tables.size && stores.length) {
          for (const store of stores) tables.add(store)
          localCopies.push(copy)
        } else await verify(copy)
      }
      const commit = async () => {
        signal?.throwIfAborted()
        scope.assertActive()
        for (const copy of localCopies) await verify(copy)
        if (current.customKey) await verify(target)
        const applied = await applyAgentConfigEdit(
          { ...proposed, expectedText: current.text },
          current
        )
        if (tables.size) {
          signal?.throwIfAborted()
          scope.assertActive()
        }
        return applied
      }
      const result = tables.size
        ? await getDb().transaction("rw", [...tables], commit)
        : await commit()
      logger.info(`[agent-config] applied a change to ${result.key}`)
      return result
    },
  }
  return createGuardedAPI(
    pluginId,
    api,
    {
      listSurfaces: "agent-config:read",
      readSurface: "agent-config:read",
      readFacts: "agent-config:read",
      checkReferences: "agent-config:read",
      readProvenance: "agent-config:read",
      applyEdit: ["agent-config:read", "agent-config:write"],
    },
    // A pure host helper over text the plugin already holds.
    { unguarded: ["redactForModel"] }
  )
}
