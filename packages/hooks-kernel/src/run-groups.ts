/**
 * Hook group filtering and sequential/parallel execution coordinator.
 *
 * Filters configured hook groups by matcher, tool kind, and agent identity,
 * dispatches handlers, records per-entry audit records, and folds outcomes
 * into the final `HookDecision`.
 */

import { extractDecision, foldOutcomes } from "./decision"
import {
  entryEffect,
  entryResult,
  hookEntryIds,
  skippedBecause,
  type HookEntryAudit,
  type HookTimings,
  type HookUnmatchedBy,
} from "./entry-audit"
import {
  handlerForEvent,
  onFailureBlocksEvent,
  timeoutBlocksEvent,
  usesNarrowExactSet,
} from "./events"
import { applyFailureContract, hookFailure } from "./failure"
import { MANAGED_FAILURE_HANDLER } from "./layers"
import { agentsMatch, ifConditionMatches, matcherMatches } from "./matcher"
import { toolKindsMatch } from "./tool-kind"
import {
  errorMessage,
  type AgentIdentity,
  type HandlerPolicy,
  type HookDecision,
  type HookGroup,
  type HookHandler,
  type HookOutcome,
  type HooksConfig,
} from "./types"

/**
 * Groups configured for `eventName` that actually contain a handler: a
 * `Stop: [{ hooks: [] }]` entry would otherwise run the whole matcher and
 * decision path on every fire to arrive at no decision.
 */
export function groupsForEvent(
  hooksConfig: HooksConfig | undefined | null,
  eventName: string
): HookGroup[] {
  const arr = hooksConfig ? hooksConfig[eventName] : undefined
  if (!Array.isArray(arr)) return []
  return arr.filter((g) => Array.isArray(g?.hooks) && g.hooks.length > 0)
}

/** The selector that keeps `group` from applying to this fire, or `null` when it applies. */
export function groupExclusion(
  group: HookGroup,
  eventName: string,
  target: string | null,
  identity?: AgentIdentity,
  toolKind?: string
): HookUnmatchedBy | null {
  // `null` target: the event takes no matcher, so a configured one is ignored.
  if (target !== null && !matcherMatches(group.matcher, target, usesNarrowExactSet(eventName))) {
    return "matcher"
  }
  // Orthogonal to `matcher`: `matcher` narrows by tool name, `toolKinds` by
  // what the call does, `agents` by producer, the last on every event
  // including the matcher-less ones.
  if (!toolKindsMatch(group.toolKinds, toolKind)) return "toolKinds"
  if (!agentsMatch(group.agents, identity)) return "agents"
  return null
}

/** Whether `group` applies to this fire. */
export function groupApplies(
  group: HookGroup,
  eventName: string,
  target: string | null,
  identity?: AgentIdentity,
  toolKind?: string
): boolean {
  return groupExclusion(group, eventName, target, identity, toolKind) === null
}

/** Whether a handler is fire-and-forget: it never takes part in the decision. */
export function isDetachedHandler(handler: HookHandler | null | undefined): boolean {
  return handler?.type === "command" && handler.async === true
}

/** Input parameters and handler callbacks for executing hook groups via {@link runHookGroups}. */
export interface RunHookGroupsOptions {
  eventName: string
  groups: readonly (HookGroup | null | undefined)[]
  /** The matcher target ({@link hookMatchTarget}); `null` ignores matchers. */
  target: string | null
  identity?: AgentIdentity
  /** The fire's `tool_kind` ({@link hookToolKind}), for `toolKinds` selectors. */
  toolKind?: string
  /** Tool name and structured input for handler-level `if` permission-rule filters. */
  toolName?: string
  toolInput?: unknown
  /**
   * Run one handler. The runner supplies the handler kinds it can run; the
   * entry's group, policy and (for a caller that records entries) stable id
   * ride along for a runner that reports them (a detached handler's later
   * failure, for one).
   */
  execute: (
    handler: HookHandler | null | undefined,
    entry: { group: HookGroup; policy: HandlerPolicy; entryId?: string; timings?: HookTimings }
  ) => Promise<HookOutcome> | HookOutcome
  /** The entry's policy, decided by where it came from. */
  policyOf: (handler: HookHandler | null | undefined, group: HookGroup) => HandlerPolicy
  /**
   * One record per entry of `groups` for this fire: unmatched, skipped
   * or ran, under the entry's stable id; with the entry's outcome once it
   * applied, for a caller that reports its text. The zero-based position in
   * config order lets a caller assemble the records after the fold.
   */
  onEntry?: (record: HookEntryAudit, outcome: HookOutcome | undefined, position: number) => void
  /**
   * What the entry point lets a hook change on this event (its capability
   * cell's effects, {@link entryEffect}); omitted, every decision is applied.
   */
  effects?: readonly string[]
  /** IDs computed before an SDK splits a single event into per-group callbacks. */
  entryIds?: string[][]
  supportsDefer?: boolean
  /** Apply the runner's output policy before attributing effects. */
  finalizeDecision?: (decision: HookDecision) => HookDecision
  now?: () => number
}

/**
 * Run every handler that applies to one fire and fold them into one decision.
 *
 * Handlers run in PARALLEL — N matching hooks cost max(runtime), not the sum,
 * and none can keep another from running — but outcomes merge in config
 * order, so the result is deterministic.
 */
export async function runHookGroups(opts: RunHookGroupsOptions): Promise<HookDecision> {
  const now = opts.now ?? Date.now
  const pending: Promise<HookOutcome>[] = []
  const onEntry = opts.onEntry
  const audits: { record: HookEntryAudit; position: number }[] = []
  // Only worth hashing for a caller that records entries.
  const ids = onEntry ? (opts.entryIds ?? hookEntryIds(opts.eventName, opts.groups)) : []
  const entryOf = (group: HookGroup, handler: HookHandler | null | undefined) => ({
    event: opts.eventName,
    ...(group.source ? { source: group.source } : {}),
    ...(group.origin ? { origin: group.origin } : {}),
    ...(handler && typeof handler === "object" && typeof handler.type === "string"
      ? { handlerType: handler.type }
      : {}),
  })
  let position = 0
  for (const [groupIndex, group] of opts.groups.entries()) {
    if (!group || typeof group !== "object") continue
    const handlers = Array.isArray(group.hooks) ? group.hooks : []
    const excludedBy = groupExclusion(
      group,
      opts.eventName,
      opts.target,
      opts.identity,
      opts.toolKind
    )
    if (excludedBy) {
      if (onEntry)
        handlers.forEach((handler, handlerIndex) =>
          onEntry(
            {
              entryId: ids[groupIndex]?.[handlerIndex] ?? "",
              ...entryOf(group, handler),
              stage: "unmatched",
              unmatchedBy: excludedBy,
            },
            undefined,
            position++
          )
        )
      continue
    }
    for (const [handlerIndex, handler] of handlers.entries()) {
      const entryPosition = position++
      const entryId = ids[groupIndex]?.[handlerIndex] ?? ""
      if (
        handler &&
        typeof handler === "object" &&
        handler.if !== undefined &&
        !ifConditionMatches(handler.if, opts.toolName, opts.toolInput)
      ) {
        if (onEntry) {
          onEntry(
            {
              entryId,
              ...entryOf(group, handler),
              stage: "unmatched",
              unmatchedBy: "if",
            },
            undefined,
            entryPosition
          )
        }
        continue
      }
      const rawPolicy = opts.policyOf(handler, group)
      const policy: HandlerPolicy =
        rawPolicy.policyClass === "user" &&
        rawPolicy.failClosed &&
        handler?.failClosed !== true &&
        handler?.onFailure === "block" &&
        !onFailureBlocksEvent(opts.eventName, handler?.type)
          ? { ...rawPolicy, failClosed: false }
          : rawPolicy
      const effective =
        handler && typeof handler === "object" ? handlerForEvent(opts.eventName, handler) : handler
      const slot = pending.length
      const timings: HookTimings | undefined = onEntry ? {} : undefined
      const startedAt = now()
      // A managed scope that could not be read blocks every action it could
      // have guarded; only the merge can place this handler (`source` is
      // never read from a file).
      const managedFailure = group.source === "managed" && handler?.type === MANAGED_FAILURE_HANDLER
      pending.push(
        Promise.resolve()
          .then((): HookOutcome | Promise<HookOutcome> => {
            if (managedFailure)
              return { block: String(handler.reason ?? "Managed settings could not be used") }
            if (group.source === "builtin" && handler?.type === "builtin-unavailable") {
              return { failure: "unavailable", warning: String(handler.reason) }
            }
            return opts.execute(effective, {
              group,
              policy,
              ...(timings ? { timings } : {}),
              ...(entryId ? { entryId } : {}),
            })
          })
          .then(
            (raw) => raw ?? {},
            (error: unknown) => hookFailure.crash(errorMessage(error))
          )
          .then((raw) => {
            const normalized = raw.pluginResult ?? raw
            const merged: HookOutcome = { ...raw, ...extractDecision(normalized) }
            // A detached handler only ever reports `{}` or a spawn failure;
            // no policy can promote that into a decision.
            let outcome = isDetachedHandler(handler) ? merged : applyFailureContract(policy, merged)
            const timeoutReason = timeoutBlocksEvent(opts.eventName)
            if (timeoutReason && outcome.failure === "timeout") {
              outcome = { ...outcome, block: timeoutReason }
            }
            const latencyMs = Math.max(0, now() - startedAt)
            if (onEntry) {
              const skipped = skippedBecause(outcome)
              const result = entryResult(outcome, isDetachedHandler(handler))
              const handlerResult = entryResult(merged, isDetachedHandler(handler))
              audits[slot] = {
                position: entryPosition,
                record: {
                  entryId,
                  ...timings,
                  ...(handlerResult !== result ? { handlerResult } : {}),
                  ...entryOf(group, handler),
                  ...(skipped
                    ? { stage: "skipped", skippedBecause: skipped }
                    : { stage: "ran", startedAt, latencyMs }),
                  result,
                  ...(!skipped && outcome.failure ? { failure: outcome.failure } : {}),
                  // A fenced guard still blocks: what it decided is its effect.
                  effect: entryEffect(result, opts.effects),
                },
              }
            }
            return outcome
          })
      )
    }
  }
  const outcomes = await Promise.all(pending)
  const folded = foldOutcomes(outcomes, opts.supportsDefer)
  const decision = opts.finalizeDecision?.(folded) ?? folded
  if (onEntry) {
    // Only the prefix through the first block contributes. Within that
    // prefix, the final writer of each mutation and strongest permission win.
    let lastInput = -1
    let lastOutput = -1
    let permission = -1
    let block = -1
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.updatedInput !== undefined) lastInput = index
      if (outcome.updatedToolOutput !== undefined) lastOutput = index
      if (
        permission < 0 &&
        outcome.permissionDecision === decision.permissionDecision &&
        decision.permissionDecision !== undefined
      )
        permission = index
      if (outcome.block !== undefined) {
        block = index
        break
      }
    }
    // Post-tool blocks can carry feedback alongside the output. A denied
    // pre-tool call, however, consumes neither its rewrite nor its context.
    const projectedBlock = decision.block !== undefined && folded.block === undefined
    const rejectsInput =
      decision.block !== undefined &&
      (opts.eventName === "PreToolUse" ||
        opts.eventName === "PreModelSwitch" ||
        opts.eventName === "UserPromptSubmit") &&
      entryEffect("blocked", opts.effects) === "applied"
    for (const [index, { record, position }] of audits.entries()) {
      if (projectedBlock) record.finalResult = "blocked"
      const outcome = outcomes[index]!
      const discarded =
        projectedBlock || (rejectsInput && index !== block) || (block >= 0 && index > block)
      const rewrites = index === lastInput || index === lastOutput
      const lostVote =
        (record.result === "asked" ||
          record.result === "allowed" ||
          record.result === "deferred") &&
        (index !== permission || block >= 0)
      const lostRewrite = record.result === "rewrote" && !rewrites
      if (discarded) {
        if (record.effect === "applied") record.effect = "observed"
      } else if (lostVote || lostRewrite) {
        // One handler may contribute both a vote and a mutation. Attribute the
        // surviving change, retaining the handler's original result for traces.
        const surviving = rewrites
          ? "rewrote"
          : outcome.additionalContext !== undefined
            ? "context"
            : undefined
        if (surviving) {
          record.handlerResult ??= record.result
          record.result = surviving
          record.effect = entryEffect(surviving, opts.effects)
        } else {
          record.effect = "observed"
        }
      }
      onEntry(record, outcome, position)
    }
  }
  return decision
}
