import type { WorkflowDependencyLock } from "@cognia/plugin-contract/types/workflow/deployment"

/** Every sub-workflow version a lock pins, at any depth, once each. */
export function lockedVersionIds(lock: WorkflowDependencyLock | undefined): string[] {
  const ids = Object.values(lock?.workflows ?? {}).flatMap((binding) => [
    binding.versionId,
    ...lockedVersionIds(binding.dependencyLock),
  ])
  return [...new Set(ids)]
}

/**
 * The lock as a run and an invocation store it. The ids beside it are indexed,
 * so whether anything still pins a version is asked without reading the rows.
 */
export function dependencyLockFields(lock: WorkflowDependencyLock | undefined): {
  dependencyLock?: WorkflowDependencyLock
  lockedVersionIds?: string[]
} {
  if (!lock) return {}
  const ids = lockedVersionIds(lock)
  return { dependencyLock: lock, ...(ids.length > 0 ? { lockedVersionIds: ids } : {}) }
}
