/**
 * A plugin's `ctx.sourceControl`: it registers a provider, and Source Control
 * shows that provider's repositories for as long as the plugin runs and holds
 * `scm:provide`.
 *
 * The Host calls the provider and never the other way round. What comes back
 * is checked here before the page sees it, and nothing it names is opened or
 * written by the Host. An action is run by the plugin, as the person at the
 * page, with the plugin's own permissions.
 */

import { z } from "zod"
import type {
  PluginScmAction,
  PluginScmDiff,
  PluginScmProvider,
  PluginScmRegistration,
  PluginScmRepository,
  PluginScmSnapshot,
  PluginSourceControlAPI,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  bindPluginCallbacks,
  withPluginExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import { createGuardedAPI, getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { registerScmProvider, type ScmProvider } from "../provider-registry"

/** How long a provider may take over one answer. */
export const SCM_READ_TIMEOUT_MS = 30_000

const ID = z.string().min(1).max(500)
const TEXT = z.string().max(500)
const COUNT = z.number().int().nonnegative()

const unique = <T>(items: readonly T[], key: (item: T) => string) =>
  new Set(items.map(key)).size === items.length

const repositoriesSchema = z
  .array(z.object({ id: ID, label: TEXT.min(1), location: TEXT.optional() }))
  .max(100)
  .refine((all) => unique(all, (repository) => repository.id), "two repositories have one id")

const snapshotSchema = z.object({
  headline: TEXT.optional(),
  ahead: COUNT.optional(),
  behind: COUNT.optional(),
  groups: z
    .array(
      z.object({
        id: ID,
        label: TEXT.min(1),
        changes: z
          .array(
            z.object({
              path: z.string().min(1).max(4096),
              origPath: z.string().max(4096).nullish(),
              status: z.enum([
                "modified",
                "added",
                "deleted",
                "renamed",
                "untracked",
                "conflicted",
                "typeChanged",
              ]),
              detail: TEXT.optional(),
            })
          )
          .max(20_000)
          .refine((all) => unique(all, (change) => change.path), "a group lists a file twice"),
      })
    )
    .max(200)
    .refine((all) => unique(all, (group) => group.id), "two groups have one id"),
})

const side = z
  .string()
  .max(8 * 1024 * 1024, "the file is too large to show")
  .nullable()
const diffSchema = z.object({ before: side, after: side, binary: z.boolean().optional() })

const actionsSchema = z
  .array(
    z.object({
      id: ID,
      label: TEXT.min(1),
      on: z.enum(["repository", "group", "file"]),
      groups: z.array(ID).optional(),
      confirm: z.string().max(2000).optional(),
      destructive: z.boolean().optional(),
    })
  )
  .max(50)
  .refine((all) => unique(all, (action) => action.id), "two actions have one id")

function checked<T>(schema: z.ZodType<T>, value: unknown, label: string, what: string): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const [issue] = result.error.issues
  const at = issue.path.length > 0 ? ` (${issue.path.join(".")})` : ""
  throw new Error(`${label}: ${what}${at}: ${issue.message}`)
}

function isProvider(value: unknown): value is PluginScmProvider {
  const provider = value as Partial<PluginScmProvider> | null
  const optional = (member: unknown) => member === undefined || typeof member === "function"
  return (
    typeof provider?.id === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider.id) &&
    typeof provider.label === "string" &&
    provider.label.trim() !== "" &&
    typeof provider.listRepositories === "function" &&
    typeof provider.readRepository === "function" &&
    optional(provider.readDiff) &&
    optional(provider.runAction) &&
    optional(provider.onDidChange)
  )
}

const registrations = new Map<string, Set<PluginScmRegistration>>()

function register(pluginId: string, input: PluginScmProvider): PluginScmRegistration {
  if (!isProvider(input)) {
    throw new Error(
      "a source control provider needs an id, a label, listRepositories and readRepository"
    )
  }
  const { label } = input
  const actions: PluginScmAction[] = checked(
    actionsSchema,
    input.actions ?? [],
    label,
    "its actions"
  )
  if (actions.length > 0 && !input.runAction) {
    throw new Error("a source control provider with actions needs runAction")
  }
  const providerId = `${pluginId}:${input.id}`
  const guard = getPermissionGuard()
  const ended = new AbortController()

  const call = async <T>(
    run: (options: { signal: AbortSignal }) => Promise<T>,
    signals: AbortSignal[]
  ): Promise<T> => {
    if (ended.signal.aborted || !guard.check(pluginId, "scm:provide")) {
      throw new Error(`${label} is not available any more`)
    }
    const signal = AbortSignal.any([ended.signal, ...signals])
    signal.throwIfAborted()
    // A provider that does not watch the signal must not keep the page waiting.
    let abort = () => {}
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
    })
    try {
      return await Promise.race([
        withPluginExecutionContext(pluginId, { localAuthorization: LOCAL_PERSON_RUN }, async () =>
          run({ signal })
        ),
        aborted,
      ])
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  const read = async <T>(
    what: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    run: (options: { signal: AbortSignal }) => Promise<unknown>
  ): Promise<T> => {
    const deadline = AbortSignal.timeout(SCM_READ_TIMEOUT_MS)
    try {
      return checked(schema, await call(run, [signal, deadline]), label, what)
    } catch (error) {
      if (deadline.aborted && !signal.aborted && !ended.signal.aborted) {
        throw new Error(`${label} did not answer within ${SCM_READ_TIMEOUT_MS / 1000} s`, {
          cause: error,
        })
      }
      throw error
    }
  }

  const { readDiff, runAction, onDidChange } = input
  const provider: ScmProvider = {
    id: providerId,
    pluginId,
    label,
    actions,
    listRepositories: (signal) =>
      read<PluginScmRepository[]>("its repositories", repositoriesSchema, signal, (options) =>
        input.listRepositories(options)
      ),
    readRepository: (repositoryId, signal) =>
      read<PluginScmSnapshot>("its changes", snapshotSchema, signal, (options) =>
        input.readRepository(repositoryId, options)
      ),
    ...(readDiff
      ? {
          readDiff: (target, signal) =>
            read<PluginScmDiff>("a file's contents", diffSchema, signal, (options) =>
              readDiff.call(input, { ...target }, options)
            ),
        }
      : {}),
    async runAction(actionId, target) {
      const action = actions.find((candidate) => candidate.id === actionId)
      if (!action || !runAction) throw new Error(`${label} has no action "${actionId}"`)
      await call((options) => runAction.call(input, actionId, { ...target }, options), [])
    },
    ...(onDidChange
      ? {
          onDidChange: (listener) =>
            bindPluginCallbacks(
              pluginId,
              onDidChange.bind(input)
            )((event) => {
              if (ended.signal.aborted) return
              const repositoryId = (event as { repositoryId?: unknown } | undefined)?.repositoryId
              listener(typeof repositoryId === "string" ? { repositoryId } : {})
            }),
        }
      : {}),
  }

  const remove = registerScmProvider(provider)
  const owned = registrations.get(pluginId) ?? new Set()
  const registration: PluginScmRegistration = {
    providerId,
    unregister() {
      if (ended.signal.aborted) return
      ended.abort(new DOMException(`${label} was unregistered`, "AbortError"))
      stopPermissions()
      owned.delete(registration)
      remove()
    },
  }
  const stopPermissions = guard.subscribePermissionChanges(() => {
    if (!guard.check(pluginId, "scm:provide")) registration.unregister()
  })
  registrations.set(pluginId, owned.add(registration))
  return registration
}

export function createSourceControlAPI(pluginId: string): PluginSourceControlAPI {
  return createGuardedAPI<PluginSourceControlAPI>(
    pluginId,
    { registerProvider: (provider) => register(pluginId, provider) },
    { registerProvider: ["scm:provide"] }
  )
}

/** Take away everything the plugin shows, whatever it forgot to take away itself. */
export function clearScmProvidersForPlugin(pluginId: string): void {
  for (const registration of [...(registrations.get(pluginId) ?? [])]) registration.unregister()
  registrations.delete(pluginId)
}
