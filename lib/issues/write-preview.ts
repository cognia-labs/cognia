/**
 * What one issue write would do, told in full to the person who has to answer
 * for it (`lib/plugin/api/issue-write-consent.ts`).
 *
 * The description and the arguments come from the same read: a field that is
 * not described is not written, and the default project is settled before the
 * question instead of after the answer.
 */

import { getIssueCycle } from "@/lib/db/issue-cycles"
import { getLabelsByIds } from "@/lib/db/labels"
import type { IssueWriteField } from "@/lib/plugin/security/consent-broker"
import type {
  PluginIssueCreateInput,
  PluginIssueUpdatePatch,
} from "@cognia/plugin-contract/lib/plugin/api/issues-api"
import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"
import {
  assertCreateRequest,
  resolveIssue,
  resolveIssueContainer,
  resolveIssueProject,
} from "./service"

export const ISSUE_WRITE_METHODS = ["create", "update", "assign", "comment", "label"] as const
export type IssueWriteMethod = (typeof ISSUE_WRITE_METHODS)[number]

export interface DescribedIssueWrite {
  /** The issue, or for a new one the project it goes to. */
  target: string
  fields: IssueWriteField[]
  /** The described write as the arguments to make it with. */
  args: unknown[]
}

type FieldName = IssueWriteField["field"]
type FieldValue = IssueWriteField["value"]

/**
 * How each given field is shown. Keyed by the contract's own fields, so one
 * added there does not compile until it is shown here.
 */
type Shown<T> = {
  [K in keyof T]-?: [FieldName, (value: NonNullable<T[K]>) => FieldValue | Promise<FieldValue>]
}

const asGiven = <T extends string | number>(value: T): FieldValue => value

const PATCH_FIELDS: Shown<PluginIssueUpdatePatch> = {
  title: ["title", asGiven],
  description: ["description", asGiven],
  status: ["status", asGiven],
  priority: ["priority", asGiven],
  dueDate: ["dueDate", asGiven],
  estimate: ["estimate", asGiven],
  cycleId: ["cycle", cycleName],
  stage: ["stage", asGiven],
  triage: ["triage", asGiven],
}

const CREATE_FIELDS: Shown<
  Omit<PluginIssueCreateInput, "projectId" | "issueProjectId" | "projectKey">
> = {
  ...PATCH_FIELDS,
  assignee: ["assignee", actorName],
  labels: ["labels", (names) => names.join(", ")],
  labelIds: ["labels", labelNames],
  parentId: ["parent", issueName],
  blockedBy: ["blockedBy", async (ids) => (await Promise.all(ids.map(issueName))).join(", ")],
}

/** Rejects like the write itself when it names no issue, project or title. */
export async function describeIssueWrite(
  method: IssueWriteMethod,
  given: readonly unknown[]
): Promise<DescribedIssueWrite> {
  if (method === "create") {
    const input = given[0] as PluginIssueCreateInput
    assertCreateRequest(input)
    const container = await resolveIssueContainer(input)
    const project = await resolveIssueProject(container.issueProjectId)
    const { fields, kept } = await show(CREATE_FIELDS, input)
    return {
      target: project ? `${project.name} (${project.key})` : container.issueProjectId,
      fields,
      args: [{ ...kept, ...container }],
    }
  }

  const [ref, change] = given as [string, unknown]
  const issue = await resolveIssue(ref)
  if (!issue) throw new Error(`No issue matches '${ref}'`)
  const target = `${issue.identifier} ${issue.title}`
  switch (method) {
    case "update": {
      const { fields, kept } = await show(PATCH_FIELDS, change as PluginIssueUpdatePatch)
      return { target, fields, args: [issue.id, kept] }
    }
    case "assign": {
      const value = change ? actorName(change as IssueActor) : null
      return { target, fields: [{ field: "assignee", value }], args: [issue.id, change] }
    }
    case "comment":
      return {
        target,
        fields: [{ field: "comment", value: String(change) }],
        args: [issue.id, change],
      }
    case "label": {
      const { add = [], remove = [] } = change as { add?: string[]; remove?: string[] }
      return {
        target,
        fields: [
          ...(add.length ? [{ field: "addLabels" as const, value: add.join(", ") }] : []),
          ...(remove.length ? [{ field: "removeLabels" as const, value: remove.join(", ") }] : []),
        ],
        args: [issue.id, { add, remove }],
      }
    }
  }
}

/** The given fields as shown, and the same fields as written. Anything else is dropped. */
async function show<T extends object>(
  shown: Shown<T>,
  given: T
): Promise<{ fields: IssueWriteField[]; kept: Partial<T> }> {
  const fields: IssueWriteField[] = []
  const kept: Partial<T> = {}
  for (const key of Object.keys(shown) as (keyof T)[]) {
    const value = given[key]
    if (value === undefined) continue
    const [field, read] = shown[key]
    kept[key] = value
    fields.push({ field, value: value === null ? null : await read(value) })
  }
  return { fields, kept }
}

async function issueName(id: string): Promise<string> {
  const issue = await resolveIssue(id)
  return issue ? `${issue.identifier} ${issue.title}` : id
}

async function cycleName(id: string): Promise<string> {
  return (await getIssueCycle(id))?.name ?? id
}

async function labelNames(ids: readonly string[]): Promise<string> {
  const names = new Map((await getLabelsByIds(ids)).map((label) => [label.id, label.name]))
  return ids.map((id) => names.get(id) ?? id).join(", ")
}

/** The label is the caller's own text, so the id behind it is shown as well. */
function actorName(actor: IssueActor): string {
  const id = actor.id ? `${actor.kind}:${actor.id}` : actor.kind
  return actor.label ? `${actor.label} (${id})` : id
}
