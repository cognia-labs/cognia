/**
 * Per-item expressions: params such as `data.transform`'s `expression`, which
 * are evaluated once for each list item with the item bound to `$item`.
 *
 * The step executor resolves a node's whole `params` tree before the node
 * runs, when there is no item yet. It keeps these params as authored and hands
 * the executor the scope they resolve in.
 */

import type {
  StepExecutionContext,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  evalToken,
  resolveExpression,
  tokenize,
  type ExpressionScope,
} from "@/lib/workflow/runtime/expression"

/** Paths of the per-item params inside each kind's `params`. */
const ITEM_EXPRESSION_PATHS: Partial<Record<WorkflowNodeKind, readonly (readonly string[])[]>> = {
  "data.transform": [["expression"]],
  "data.aggregate": [["keyExpression"], ["numericField"]],
  "flow.join": [
    ["aggregate", "keyExpression"],
    ["aggregate", "numericField"],
  ],
}

/** Whether the param at `path` is evaluated once per list item, with `$item` bound to it. */
export function isItemExpression(
  kind: WorkflowNodeKind,
  path: readonly (string | number)[]
): boolean {
  return (ITEM_EXPRESSION_PATHS[kind] ?? []).some(
    (item) => item.length === path.length && item.every((key, index) => key === path[index])
  )
}

type Params = Record<string, unknown>

function isRecord(value: unknown): value is Params {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function copyPath(from: Params, to: Params, [key, ...rest]: readonly string[]): Params {
  if (!Object.hasOwn(from, key)) return to
  if (rest.length === 0) return { ...to, [key]: from[key] }
  const [source, target] = [from[key], to[key]]
  return isRecord(source) && isRecord(target)
    ? { ...to, [key]: copyPath(source, target, rest) }
    : to
}

/** `resolved` with the kind's per-item params put back as authored. */
export function keepItemExpressions(
  kind: WorkflowNodeKind,
  authored: Params,
  resolved: Params
): Params {
  return (ITEM_EXPRESSION_PATHS[kind] ?? []).reduce(
    (params, path) => copyPath(authored, params, path),
    resolved
  )
}

type ItemScopedContext = StepExecutionContext & { itemScope?: ExpressionScope }

/**
 * `ctx` carrying the scope for the kind's per-item params. Other kinds get
 * `ctx` back unchanged: the scope holds the outputs of nodes that are not
 * their predecessors, which an executor is not otherwise given.
 */
export function withItemScope(
  kind: WorkflowNodeKind,
  ctx: StepExecutionContext,
  itemScope: ExpressionScope
): StepExecutionContext {
  if (!ITEM_EXPRESSION_PATHS[kind]) return ctx
  const scoped: ItemScopedContext = { ...ctx, itemScope }
  return scoped
}

/**
 * Evaluate a per-item expression for `item`, written `{{ $item.field }}` or
 * just `$item.field`. An empty expression yields the item itself.
 */
export function evalItemExpression(
  expression: string,
  item: unknown,
  ctx: StepExecutionContext
): unknown {
  if (!expression) return item
  const base = (ctx as ItemScopedContext).itemScope ?? {
    upstream: ctx.upstream,
    trigger: ctx.trigger,
    staticData: {},
    params: ctx.params,
  }
  const scope: ExpressionScope = { ...base, upstream: { ...base.upstream, $item: item } }
  if (!expression.includes("{{") && tokenize(expression).length > 0) {
    return evalToken(expression, scope)
  }
  return resolveExpression(expression, scope)
}
