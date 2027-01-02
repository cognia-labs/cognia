/**
 * What an import will do under the choices made so far (ADR-0209 §5).
 *
 * The review offers two choices that both move a member's version: installing
 * the cogpack's copy, and, when an earlier import is updated, taking the new
 * version over a local edit. What installs, what the cogset pins and what
 * switching to it does all follow from the pair, so they are worked out here,
 * once, for the review and for the import itself.
 */

import { planCogsetActivation } from "@/lib/plugin/cogset/plan"
import type {
  CogsetMember,
  CogsetPluginOutcome,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import type { CogpackImportChoices, CogpackImportMemberPlan, CogpackImportPlan } from "./import"
import { cogsetMemberFromCogpack, mergeCogpackUpdate, type CogpackUpdateEntry } from "./update-diff"

type ReviewedPlan = Pick<CogpackImportPlan, "members" | "update" | "activation" | "inspected">
type ReviewMode = Pick<CogpackImportChoices, "mode" | "useNext">
type Selection = ReviewMode & Pick<CogpackImportChoices, "install">

/** The members the update leaves as the user has them. */
function keptLocalEdits(plan: ReviewedPlan, review: ReviewMode): Map<string, CogpackUpdateEntry> {
  if (review.mode !== "update") return new Map()
  return new Map(
    (plan.update?.entries ?? [])
      .filter((entry) => entry.next && entry.localEdited && !review.useNext.has(entry.pluginId))
      .map((entry) => [entry.pluginId, entry])
  )
}

/**
 * Members the user took out of the cogset since the last import and has not
 * asked back: this import neither installs nor lists them.
 */
export function leftOutCogpackMembers(plan: ReviewedPlan, review: ReviewMode): Set<string> {
  return new Set(
    [...keptLocalEdits(plan, review).values()]
      .filter((entry) => !entry.current)
      .map((entry) => entry.pluginId)
  )
}

/** The user can pick the cogpack's copy of this member. */
export function canInstallCogpackMember(member: CogpackImportMemberPlan): boolean {
  return (
    !!member.install &&
    (member.installByDefault ||
      member.status === "different-version" ||
      member.status === "different-source")
  )
}

/**
 * The members to install. `picked` holds the ticks the user set by hand; the
 * rest follow the review's default, which keeps the installed version of a
 * member whose local edit is kept.
 */
export function selectedCogpackInstalls(
  plan: ReviewedPlan,
  review: ReviewMode,
  picked: ReadonlyMap<string, boolean>
): Set<string> {
  const kept = keptLocalEdits(plan, review)
  const leftOut = leftOutCogpackMembers(plan, review)
  return new Set(
    plan.members
      .filter((member) => {
        const id = member.member.id
        if (leftOut.has(id) || !canInstallCogpackMember(member)) return false
        return (
          picked.get(id) ??
          (member.installByDefault && !(member.status === "different-version" && kept.has(id)))
        )
      })
      .map((member) => member.member.id)
  )
}

/**
 * The cogset the import writes. A member that names a version names the one
 * the import leaves installed. `landed` is what was installed; the review
 * leaves it out and assumes every ticked install works.
 */
export function importedCogsetMembers(
  plan: ReviewedPlan,
  selection: Selection,
  landed: ReadonlySet<string> = selection.install
): CogsetMember[] {
  const members =
    selection.mode === "update" && plan.update
      ? mergeCogpackUpdate(plan.update.entries, selection.useNext)
      : plan.inspected.manifest.members.map(cogsetMemberFromCogpack)
  const plans = new Map(plan.members.map((member) => [member.member.id, member]))
  const versionLeft = (id: string): string | undefined => {
    const member = plans.get(id)
    if (!member) return undefined
    if (landed.has(id) || member.status === "same" || member.status === "different-source")
      return member.member.version
    // Kept by the user. After a failed install the wanted version stays named.
    return member.status === "different-version" && !selection.install.has(id)
      ? member.installedVersion
      : undefined
  }
  return members.map((member) => {
    const version = member.expectedVersion && versionLeft(member.pluginId)
    return version ? { ...member, expectedVersion: version } : member
  })
}

export interface ImportedCogsetPreview {
  /** The enabled plugins switching turns off. */
  turnsOff: string[]
  /** Plugins it turns on that would wait for a service nothing here provides. */
  waiting: CogsetPluginOutcome[]
}

/**
 * What switching to the imported cogset does, planned from the members,
 * versions and manifests the import leaves installed.
 */
export function previewImportedCogset(
  plan: ReviewedPlan,
  selection: Selection
): ImportedCogsetPreview {
  if (!plan.activation) return { turnsOff: [], waiting: [] }
  const installed = new Map(plan.activation.installed.map((plugin) => [plugin.id, plugin]))
  for (const { member, manifest } of plan.members) {
    if (!selection.install.has(member.id)) continue
    const now = installed.get(member.id)
    installed.set(member.id, {
      id: member.id,
      version: member.version,
      enabled: now?.enabled ?? false,
      // A git member has no manifest until it is fetched.
      manifest: (manifest as Record<string, unknown> | undefined) ?? { id: member.id },
      ...(now?.config ? { config: now.config } : {}),
    })
  }
  const { disable, problems } = planCogsetActivation({
    members: importedCogsetMembers(plan, selection),
    alwaysOn: plan.activation.alwaysOn,
    installed: [...installed.values()],
    isBlocked: plan.activation.isBlocked,
    services: plan.activation.services,
  })
  return {
    turnsOff: disable,
    waiting: problems.filter((problem) => problem.reason === "waiting-for-service"),
  }
}
