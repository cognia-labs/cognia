/**
 * First-turn setup recommendations injected into a newly coordinated project.
 *
 * Inspects workspace roots and active schedules to prompt the coordinator to
 * suggest initial exploration threads via `propose_threads` once per project.
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ScheduledTask } from "@/types/scheduler"
import { primaryRootOf } from "@/lib/workspace/roots"

/** Maximum number of active workspace schedules listed in the first-turn setup section. */
export const SETUP_MAX_SCHEDULES = 8

/** Workspace roots and schedule summaries passed to {@link buildSetupRecommendationsSection}. */
export interface SetupFacts {
  project: Partial<Pick<Project, "roots">>
  schedules: ReadonlyArray<Pick<ScheduledTask, "name" | "status">>
}

/** Whether to offer setup: never offered, and nothing has been started yet. */
export function shouldOfferSetup(input: {
  setupOfferedAt: number | undefined
  threadCount: number
}): boolean {
  return input.setupOfferedAt === undefined && input.threadCount === 0
}

/** Render the one-time setup recommendations prompt section from workspace facts. */
export function buildSetupRecommendationsSection(facts: SetupFacts): string {
  const roots = facts.project.roots ?? []
  const primary = primaryRootOf(facts.project)
  const others = roots.filter((root) => root.id !== primary?.id)
  const schedules = facts.schedules.slice(0, SETUP_MAX_SCHEDULES)
  const lines = [
    "## Project setup (first turn only)",
    "This project was just set up. After answering the user, offer a starting plan with propose_threads — the user starts what they want. Offer this once; do not repeat it on later turns.",
    "Suggested threads:",
    primary
      ? `- An exploration thread that maps ${primary.label?.trim() || primary.path}: layout, build and test commands, and where the work in the user's request would land.`
      : "- An exploration thread that maps the working folder: layout, build and test commands.",
    ...others.map(
      (root) =>
        `- A thread for ${root.label?.trim() || root.path} (root_id ${root.id}) if the request touches it.`
    ),
  ]
  if (schedules.length > 0) {
    lines.push(
      "",
      "Schedules already running in this workspace (they keep running; mention any that overlap the plan):",
      ...schedules.map((task) => `- ${task.name} (${task.status})`)
    )
    if (facts.schedules.length > schedules.length) {
      lines.push(`- …and ${facts.schedules.length - schedules.length} more`)
    }
  }
  return lines.join("\n")
}
