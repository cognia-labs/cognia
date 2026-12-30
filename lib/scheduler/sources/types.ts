/**
 * Adapter contract for the unified scheduler page.
 *
 * Each source (app / workflow / backup / plugin / system) implements this
 * interface and is registered with `SchedulerSourceRegistry`. The interface
 * is intentionally small: read once via `subscribe`, mutate via narrow CRUD
 * methods, dispatch lifecycle through `runNow` / `pause` / `resume`.
 *
 * Why `subscribe` instead of returning an Observable: Dexie's liveQuery
 * already exposes a `subscribe(observer)` shape, and the rest of the app's
 * react integration revolves around `useLiveQuery`. Sticking to a plain
 * subscribe API keeps the contract Dexie-shaped without dragging RxJS in.
 */

import type { BackupDestination } from "@/types/scheduler"
import type { UnifiedScheduledItem, ScheduledItemKind } from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

export type ItemActionArgs = [sourceId: string, target?: UnifiedScheduledItem["actionTarget"]]

type SourceActionArgs = [sourceId: string, target?: UnifiedScheduledItem["actionTarget"] | string]

export function sourceArgs(
  item: Pick<UnifiedScheduledItem, "sourceId" | "actionTarget" | "systemTarget">
): SourceActionArgs {
  return item.systemTarget ? [item.sourceId, item.systemTarget] : taskArgs(item)
}

export function taskArgs(
  item: Pick<UnifiedScheduledItem, "sourceId" | "actionTarget">
): ItemActionArgs {
  return item.actionTarget ? [item.sourceId, item.actionTarget] : [item.sourceId]
}

export interface ScheduledItemSubscription {
  unsubscribe(): void
}

export interface ScheduledItemSourceObserver {
  loading?(): void
  next(items: UnifiedScheduledItem[]): void
  error?(err: unknown): void
}

export interface ScheduledSourceRunResult {
  status: "accepted" | "skipped" | "failed" | "completed"
  reason?: string
  unrecorded?: readonly BackupDestination[]
}

export interface ListRunsOptions {
  /**
   * When set, return runs started at or after this Unix ms timestamp instead of
   * truncating a time-window query by a flat row cap (WTA-07).
   */
  since?: number
}

/**
 * Adapter contract per source. Generic create/update inputs because each
 * source consumes a different payload shape (workflow trigger needs cron +
 * workflowId; backup needs cron + retention; plugin needs cron + handler).
 * The form layer dispatches the right shape to `getSource(kind)`.
 */
export interface ScheduledItemSource<CreateInput = unknown, UpdateInput = unknown> {
  readonly kind: ScheduledItemKind

  /**
   * Subscribe to the current set of items. Implementations MUST emit at least
   * once on subscription with the latest snapshot, then emit again whenever
   * the underlying storage changes. Disposing the returned subscription must
   * stop all further emissions.
   */
  subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription

  /** One-shot read of all items in this source. */
  list(): Promise<UnifiedScheduledItem[]>

  readonly liveRuns?: boolean
  readonly sharedRunsLive?: boolean
  readonly sharedTaskRuns?: (limit: number, since?: number) => Promise<UnifiedExecutionRun[]>
  listExtraRuns?(limit: number, options?: ListRunsOptions): Promise<UnifiedExecutionRun[]>

  /** One-shot read of recent executions owned by this source, newest first. */
  listRuns?(limit: number, options?: ListRunsOptions): Promise<UnifiedExecutionRun[]>

  /** One-shot read of a single item by source-native id. */
  get(sourceId: string): Promise<UnifiedScheduledItem | undefined>

  /**
   * Persist a new item. Returns the canonical unified shape of the just-
   * created item (after id assignment / next-run computation).
   */
  create(input: CreateInput): Promise<UnifiedScheduledItem>

  /** Partial update — fields the caller wants to change. */
  update(sourceId: string, input: UpdateInput): Promise<void>

  delete(...args: SourceActionArgs): Promise<void>

  pause(...args: SourceActionArgs): Promise<void>

  resume(...args: SourceActionArgs): Promise<void>

  runNow(...args: SourceActionArgs): Promise<void | ScheduledSourceRunResult>
}
