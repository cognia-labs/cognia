/**
 * What a conversation's environment choice came to (ADR-0281): nothing, one
 * environment, or one that cannot be used. The last stops the work; it never
 * goes on without the variables or the isolation it was given.
 */

import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type {
  EnvironmentChoice,
  ProjectEnvironment,
} from "@cognia/plugin-contract/types/project-environment"

export type ChosenEnvironment =
  | { kind: "none" }
  | { kind: "environment"; environment: ProjectEnvironment }
  | {
      kind: "unavailable"
      environmentId: string
      reason: "missing" | "disabled"
      /** Known only while the environment still exists. */
      name?: string
    }

/** A workspace's environments as one read of the place that keeps them. */
export interface WorkspaceEnvironments {
  /** Null: work without an environment of its own uses none. */
  defaultEnvironmentId: string | null
  /** Newest edit first. */
  environments: ProjectEnvironment[]
}

/**
 * The environment `choice` stands for. One that is gone or disabled is
 * reported, never replaced: another one can ask for the opposite, such as host
 * processes instead of a container.
 */
export function chooseEnvironment(
  { defaultEnvironmentId, environments }: WorkspaceEnvironments,
  choice: EnvironmentChoice | undefined
): ChosenEnvironment {
  if (choice?.kind === "none") return { kind: "none" }
  const id = choice?.kind === "environment" ? choice.environmentId : defaultEnvironmentId
  if (!id) return { kind: "none" }
  const environment = environments.find((row) => row.id === id)
  if (!environment) return { kind: "unavailable", environmentId: id, reason: "missing" }
  return environment.isEnabled
    ? { kind: "environment", environment }
    : { kind: "unavailable", environmentId: id, reason: "disabled", name: environment.name }
}

/**
 * The workspace whose environments a conversation uses. None for a scratch
 * folder or a folder on an SSH machine: both are outside the checkout.
 */
export function environmentWorkspaceOf(
  context: SessionExecutionContext | undefined
): string | undefined {
  const binding = context?.workspaceBinding?.kind
  return binding === "managed" || binding === "ssh" ? undefined : context?.projectId
}

/** The chosen environment is gone or disabled. The person has to choose another. */
export class EnvironmentUnavailableError extends Error {
  readonly code = "environment_unavailable"

  constructor(readonly choice: Extract<ChosenEnvironment, { kind: "unavailable" }>) {
    super(
      choice.reason === "disabled"
        ? `The environment "${choice.name ?? choice.environmentId}" is disabled. Enable it or choose another.`
        : "The chosen environment no longer exists. Choose another."
    )
    this.name = "EnvironmentUnavailableError"
  }
}

/** The environment to use, `undefined` for none. Throws when it cannot be used. */
export function usableEnvironment(chosen: ChosenEnvironment): ProjectEnvironment | undefined {
  if (chosen.kind === "unavailable") throw new EnvironmentUnavailableError(chosen)
  return chosen.kind === "environment" ? chosen.environment : undefined
}

/** One string per choice, for keys, comparisons and select values. */
export function environmentChoiceKey(choice: EnvironmentChoice | undefined): string {
  return choice?.kind === "environment" ? `id:${choice.environmentId}` : (choice?.kind ?? "default")
}

export function environmentChoiceOf(key: string): EnvironmentChoice {
  if (key === "none" || key === "default") return { kind: key }
  return { kind: "environment", environmentId: key.slice("id:".length) }
}
