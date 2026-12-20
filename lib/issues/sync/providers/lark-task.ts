/**
 * Feishu/Lark Task v2 as a sync provider (spec 2026-09-06 D10).
 *
 * One `lark-tasklist` resource binds one tasklist to one container. Tasks
 * become local issues, sections become cycles (kind `cycle`), the assignee
 * member's name is cached as the assignee label, and completion maps onto the
 * board's status by category (a task is open or done, nothing in between, so
 * `coarseStatus` keeps a local `in_progress` where it is).
 *
 * Push covers title, description, due date and completion. A Lark task has
 * no priority, no labels and no estimate, so those never leave.
 */

import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { LarkAuthedApi } from "@/lib/auth-providers/feishu/authed-api"
import { readIssueSyncSource } from "../kept-copy-source"
import type {
  Issue,
  IssueExternalRef,
  IssueProject,
  IssueStatus,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type {
  IssueSyncBinding,
  IssueSyncProvider,
  PullOptions,
  PullResult,
  PullPage,
  PullPageOptions,
  PushOutcome,
  RemoteCycle,
  RemoteIssue,
  RemotePatch,
} from "../types"
import {
  createLarkTask,
  withIssueLarkBindingApi,
  issueLarkError,
  listLarkTasklistTasksPage,
  listLarkSections,
  listLarkTasklistTasks,
  updateLarkTask,
  type LarkTask,
  type LarkTaskPatch,
} from "./lark-api"

export const LARK_TASK_PROVIDER_ID = "lark-task"

export const LARK_TASK_PULL_FIELDS: readonly IssueSyncField[] = [
  "title",
  "description",
  "status",
  "assignee",
  "dueDate",
  "cycle",
]
export const LARK_TASK_PUSH_FIELDS: readonly IssueSyncField[] = [
  "title",
  "description",
  "status",
  "dueDate",
]

export function sectionExternalId(guid: string): string {
  return `section/${guid}`
}

export interface LarkTaskProviderDeps {
  /** Test seam over `withLarkAuthedApi`. */
  withApi?: <T>(
    adapterId: string,
    fn: (api: LarkAuthedApi) => Promise<T>,
    credentialContext?: PersonalCredentialContext
  ) => Promise<T>
  /** Pin all calls in a prepared pass to this authorization. */
  expectedAuthorizationEpoch?: string
  now?: () => number
}

export function larkTaskToRemote(task: LarkTask, tasklistGuid: string): RemoteIssue {
  const assignee = task.members.find((member) => member.role === "assignee")
  const placement = task.tasklists.find((entry) => entry.tasklistGuid === tasklistGuid)
  return {
    externalId: task.guid,
    ...(task.url ? { url: task.url } : {}),
    label: task.summary,
    title: task.summary,
    description: task.description ?? "",
    status: task.completedAt !== undefined ? "done" : "todo",
    coarseStatus: true,
    assigneeLabel: assignee?.name ?? (assignee ? assignee.id : null),
    dueDate: task.dueAt ?? null,
    cycleExternalId: placement?.sectionGuid ? sectionExternalId(placement.sectionGuid) : null,
    remoteUpdatedAt: task.updatedAt ?? task.createdAt ?? 0,
  }
}

/** A board status onto a task's only two states. */
export function statusToLarkCompleted(status: IssueStatus): boolean {
  const category = statusCategoryOf(status)
  return category === "completed" || category === "canceled"
}

export function toLarkTaskPatch(patch: RemotePatch): LarkTaskPatch {
  const out: LarkTaskPatch = {}
  if (patch.title !== undefined) out.summary = patch.title
  if (patch.description !== undefined) out.description = patch.description ?? ""
  if (patch.dueDate !== undefined) out.dueAt = patch.dueDate
  if (patch.status !== undefined) out.completed = statusToLarkCompleted(patch.status)
  return out
}

export function createLarkTaskSyncProvider(deps: LarkTaskProviderDeps = {}): IssueSyncProvider {
  const sourceApi = (
    api: LarkAuthedApi,
    binding: IssueSyncBinding,
    tasklistGuid: string
  ): LarkAuthedApi => ({
    ...api,
    get: <T>(path: string) =>
      path.split("?")[0] ===
      `/open-apis/task/v2/tasklists/${encodeURIComponent(tasklistGuid)}/tasks`
        ? readIssueSyncSource(binding, () => api.get<T>(path))
        : api.get<T>(path),
  })
  const withApi = <T>(
    binding: IssueSyncBinding,
    fn: (api: LarkAuthedApi) => Promise<T>,
    credentialContext?: PersonalCredentialContext,
    signal?: AbortSignal
  ): Promise<T> =>
    withIssueLarkBindingApi(binding, fn, {
      credentialContext,
      signal,
      expectedAuthorizationEpoch: deps.expectedAuthorizationEpoch,
      withApi: deps.withApi,
    }).catch((error) => {
      throw issueLarkError(error)
    })
  const now = deps.now ?? Date.now

  const provider: IssueSyncProvider = {
    completeFullScan: true,
    fullScanOnly: true,
    ...(!deps.withApi && !deps.expectedAuthorizationEpoch
      ? {
          prepare: async (
            binding: IssueSyncBinding,
            credentialContext?: PersonalCredentialContext
          ) => {
            const resource = binding.resource
            if (resource.kind !== "lark-tasklist") throw new Error("Invalid Lark binding")
            const { larkActingKey, resolveLarkConnection, larkConnectionAdapter } =
              await import("@/lib/auth-providers/feishu/host-auth")
            const restored = binding.connectionRef
              ? await larkConnectionAdapter(binding.connectionRef)
              : undefined
            const connection =
              restored?.connection ??
              (await resolveLarkConnection(
                resource.adapterId,
                await larkActingKey(resource.adapterId, credentialContext),
                credentialContext
              ))
            if (restored) binding.resource = { ...resource, adapterId: restored.adapterId }
            const epoch = connection.hostMetadata?.authorizationEpoch
            if (!epoch) throw new Error("Lark authorization epoch unavailable")
            return {
              provider: createLarkTaskSyncProvider({ ...deps, expectedAuthorizationEpoch: epoch }),
              connectionRef: connection.id,
            }
          },
        }
      : {}),
    id: LARK_TASK_PROVIDER_ID,
    label: "Lark tasks",
    resource: {
      label: "Lark tasks",
      kind: "lark-tasklist",
      schemaVersion: 1,
      schema: { type: "object", properties: {} },
      describe: (config) => ({
        key: `${config.adapterId}:${config.tasklistGuid}`,
        label: String(config.name),
      }),
    },
    pullFields: LARK_TASK_PULL_FIELDS,
    pushFields: LARK_TASK_PUSH_FIELDS,

    resolveBindings(containers: readonly IssueProject[]): IssueSyncBinding[] {
      const seen = new Set<string>()
      const bindings: IssueSyncBinding[] = []
      for (const container of [...containers].sort((a, b) => a.id.localeCompare(b.id))) {
        for (const resource of container.resources) {
          if (resource.kind !== "lark-tasklist") continue
          const key = `${resource.adapterId}:${resource.tasklistGuid}`
          if (seen.has(`${container.id}:${key}`)) continue
          seen.add(`${container.id}:${key}`)
          bindings.push({
            providerId: LARK_TASK_PROVIDER_ID,
            projectId: container.projectId,
            issueProjectId: container.id,
            projectKey: container.key,
            resource,
            key,
          })
        }
      }
      return bindings
    },

    async pullPage(binding: IssueSyncBinding, options: PullPageOptions): Promise<PullPage> {
      const resource = binding.resource
      if (resource.kind !== "lark-tasklist") throw new Error("not a lark-tasklist binding")
      return withApi(
        binding,
        async (api) => {
          const listed = await listLarkTasklistTasksPage(
            sourceApi(api, binding, resource.tasklistGuid),
            resource.tasklistGuid,
            options.page
          )
          options.signal?.throwIfAborted()
          const sections = await listLarkSections(api, resource.tasklistGuid)
          return {
            items: listed.tasks.map((task) => larkTaskToRemote(task, resource.tasklistGuid)),
            cycles: sections.map((section) => ({
              externalId: sectionExternalId(section.guid),
              kind: "cycle",
              name: section.name,
              status: "active",
            })),
            ...(listed.nextPage ? { nextPage: listed.nextPage } : { cursor: String(now()) }),
          }
        },
        options.credentialContext,
        options.signal
      )
    },

    async pull(binding: IssueSyncBinding, options: PullOptions): Promise<PullResult> {
      const resource = binding.resource
      if (resource.kind !== "lark-tasklist") throw new Error("not a lark-tasklist binding")
      return withApi(
        binding,
        async (api) => {
          const [sections, listed] = await Promise.all([
            listLarkSections(api, resource.tasklistGuid),
            listLarkTasklistTasks(
              sourceApi(api, binding, resource.tasklistGuid),
              resource.tasklistGuid
            ),
          ])
          const cycles: RemoteCycle[] = sections.map((section) => ({
            externalId: sectionExternalId(section.guid),
            kind: "cycle",
            name: section.name,
            status: "active",
          }))
          // The Task API has no `since`, so the watermark filters client-side.
          const items = listed.tasks
            .map((task) => larkTaskToRemote(task, resource.tasklistGuid))
            .filter(
              (item) =>
                options.full || options.since === undefined || item.remoteUpdatedAt >= options.since
            )
          return { items, cycles, notModified: false, truncated: listed.truncated }
        },
        options.credentialContext,
        options.signal
      )
    },

    async push(
      binding: IssueSyncBinding,
      ref: IssueExternalRef,
      patch: RemotePatch,
      _issue: Issue,
      context: { signal?: AbortSignal; credentialContext?: PersonalCredentialContext }
    ): Promise<PushOutcome> {
      const resource = binding.resource
      if (resource.kind !== "lark-tasklist") throw new Error("not a lark-tasklist binding")
      const updated = await withApi(
        binding,
        (api) => updateLarkTask(api, ref.externalId, toLarkTaskPatch(patch), now()),
        context.credentialContext,
        context.signal
      )
      return {
        status: "applied",
        ...(updated?.updatedAt !== undefined ? { remoteUpdatedAt: updated.updatedAt } : {}),
      }
    },

    async create(
      binding: IssueSyncBinding,
      issue: Issue,
      credentialContext?: PersonalCredentialContext
    ): Promise<IssueExternalRef> {
      const resource = binding.resource
      if (resource.kind !== "lark-tasklist") throw new Error("not a lark-tasklist binding")
      const task = await withApi(
        binding,
        (api) =>
          createLarkTask(api, {
            tasklistGuid: resource.tasklistGuid,
            summary: issue.title,
            ...(issue.description ? { description: issue.description } : {}),
            ...(issue.dueDate !== undefined ? { dueAt: issue.dueDate } : {}),
          }),
        credentialContext
      )
      if (!task) throw new Error("Lark did not return the created task")
      return {
        provider: LARK_TASK_PROVIDER_ID,
        externalId: task.guid,
        ...(task.url ? { url: task.url } : {}),
        label: task.summary,
        syncedAt: now(),
        remoteUpdatedAt: task.updatedAt ?? task.createdAt ?? now(),
        meta: { binding: binding.key },
      }
    },
  }
  return provider
}
