/**
 * What another device sends about environments, checked the way a Host must:
 * nothing is trusted (ADR-0281). The same checks run on the sending side for a
 * workspace that takes its environments along, so both refuse the same ones.
 */

import { z } from "zod"

import type {
  DeleteProjectEnvironmentInput,
  ProjectEnvironmentDefinition,
  SaveProjectEnvironmentInput,
} from "@/lib/db/project-environments"
import type { EnvironmentForecastRequest } from "@/lib/workspace/environment-forecast"
import type {
  ProjectEnvironmentBootstrapAgent,
  ProjectRuntimeSelection,
} from "@cognia/plugin-contract/types/project-environment"

/**
 * What the message of a refused request starts with. Only the message leaves
 * the Host's write channel, so `map_desktop_write_bridge_error` in
 * `crates/cognia-companion-rpc/src/rpc.rs` reads this, strips it, and answers
 * 400 instead of 500.
 */
export const REQUEST_INVALID_SENTINEL = "[REQUEST_INVALID]"

export class HostRequestInvalidError extends Error {
  readonly code = "invalid_argument"
  constructor(message: string) {
    super(`${REQUEST_INVALID_SENTINEL} ${message}`)
    this.name = "HostRequestInvalidError"
  }
}

const id = z.string().trim().min(1).max(256)
const label = z.string().trim().min(1).max(200)
const SCRIPT_MAX = 100_000
const TEXT_MAX = 32_768
const ENTRIES_MAX = 500

const script = z.strictObject({
  default: z.string().max(SCRIPT_MAX),
  byOs: z
    .strictObject({
      macos: z.string().max(SCRIPT_MAX).optional(),
      windows: z.string().max(SCRIPT_MAX).optional(),
      linux: z.string().max(SCRIPT_MAX).optional(),
    })
    .optional(),
})

const policy = z.strictObject({
  requiredRuntimeCapabilities: z.array(
    z.enum(["filesystem", "process", "terminal", "editor", "browser", "network_policy", "sandbox"])
  ),
  allowedDomains: z.array(z.string().max(1_000)).max(ENTRIES_MAX).optional(),
  network: z.enum(["off", "allowlist", "on"]).optional(),
  requireSandbox: z.boolean().optional(),
  cacheKey: z.string().max(1_000).optional(),
})

/**
 * The runtime selection and the bootstrap Agent have validators of their own,
 * which every save (`assertEnvironmentDefinition`) and every run performs.
 */
const checkedOnSave = z.record(z.string(), z.unknown())

const definition: z.ZodType<ProjectEnvironmentDefinition> = z.strictObject({
  id,
  projectId: id,
  name: label,
  isEnabled: z.boolean(),
  setupScript: script,
  actions: z
    .array(
      z.strictObject({
        id,
        name: z.string().max(200),
        icon: z.string().max(200).optional(),
        script,
      })
    )
    .max(ENTRIES_MAX),
  variables: z.record(z.string().min(1).max(1_000), z.string().max(TEXT_MAX)),
  keyringReferences: z
    .array(z.strictObject({ variable: z.string().min(1).max(1_000), keyringRef: id }))
    .max(ENTRIES_MAX),
  policy: policy.optional(),
  runtime: (checkedOnSave as unknown as z.ZodType<ProjectRuntimeSelection>).optional(),
  setupReuse: z
    .strictObject({
      enabled: z.boolean(),
      inputs: z.array(z.string().max(4_096)),
      outputs: z.array(z.string().max(4_096)),
    })
    .optional(),
  bootstrapAgent: (
    checkedOnSave as unknown as z.ZodType<ProjectEnvironmentBootstrapAgent>
  ).optional(),
})

const write = {
  baseRevision: z.number().int().positive().nullable(),
  defaultEnvironmentId: id.nullable().optional(),
}

/**
 * The requests as they cross. `scripts/build/companion-request-schema-contracts.mjs`
 * publishes them as the commands' schemas, so this file imports nothing that
 * Node could not load on its own.
 */
export const ENVIRONMENT_REQUESTS = {
  list: z.strictObject({
    projectId: id.optional(),
    rootPath: z.string().trim().min(1).max(4_096).optional(),
  }),
  save: z.strictObject({ environment: definition, ...write }),
  delete: z.strictObject({ projectId: id, environmentId: id, ...write }),
  /** What the next run would do (`lib/workspace/environment-forecast.ts`). */
  preview: z.strictObject({
    projectId: id.optional(),
    sessionId: id.optional(),
    agentId: id.optional(),
    environment: z
      .discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("none") }),
        z.strictObject({ kind: z.literal("environment"), environmentId: id }),
      ])
      .optional(),
    draft: z
      .strictObject({
        runtime: (checkedOnSave as unknown as z.ZodType<ProjectRuntimeSelection>).optional(),
        policy: policy.optional(),
      })
      .optional(),
  }),
  /** The set a workspace takes along to a Host that does not have it. */
  definitions: z.array(definition).max(100),
}

/** What the RPC layer checks or adds itself, and is no part of the request. */
const RPC_FIELDS = new Set(["adminLease", "admin_lease", "pairedReader"])

function requestOf(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return {}
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !RPC_FIELDS.has(key)))
}

function parsed<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (result.success) return result.data
  const [issue] = result.error.issues
  throw new HostRequestInvalidError(`${issue.path.join(".") || "request"}: ${issue.message}`)
}

export function parseEnvironmentSave(raw: unknown): SaveProjectEnvironmentInput {
  return parsed(ENVIRONMENT_REQUESTS.save, requestOf(raw))
}

export function parseEnvironmentDelete(raw: unknown): DeleteProjectEnvironmentInput {
  return parsed(ENVIRONMENT_REQUESTS.delete, requestOf(raw))
}

/** Which workspace a device asks about: by id, or by the folder it works in. */
export function parseEnvironmentList(raw: unknown): { projectId?: string; rootPath?: string } {
  return parsed(ENVIRONMENT_REQUESTS.list, requestOf(raw))
}

export function parseEnvironmentPreview(raw: unknown): EnvironmentForecastRequest {
  return parsed(ENVIRONMENT_REQUESTS.preview, requestOf(raw))
}

export function parseEnvironmentDefinitions(raw: unknown): ProjectEnvironmentDefinition[] {
  return parsed(ENVIRONMENT_REQUESTS.definitions, raw)
}
