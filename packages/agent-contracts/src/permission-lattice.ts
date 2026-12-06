/**
 * The one ordering of agent permission modes (ADR-0268 §8).
 *
 * Every place that compares two modes — a composition's or a capability
 * grant's ceiling, a parent run narrowing a child, an external adapter
 * clamping a mode it cannot enforce, a paired Host answering `set_mode`, the
 * biometric gate deciding whether a switch is an escalation — reads this
 * chain. The modes form a total order by what a run may do without a person
 * saying yes, so the meet of two modes is simply the lower one:
 *
 *   plan < dontAsk < default < acceptEdits < auto < bypassPermissions
 *
 * - `plan` runs nothing that changes anything.
 * - `dontAsk` runs what is pre-approved and denies the rest without asking;
 *   whatever it may do, `default` may do too (and may ask for more), so it
 *   sits below `default`. Under a `dontAsk` ceiling nobody is there to ask,
 *   which is why the meet of `dontAsk` and `acceptEdits` is `dontAsk`.
 * - `default` asks for anything not pre-approved.
 * - `acceptEdits` also applies file edits without asking.
 * - `auto` lets a reviewer answer what would otherwise be asked.
 * - `bypassPermissions` skips every check.
 */
export const PERMISSION_MODES = [
  "plan",
  "dontAsk",
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

/** The modes a protocol speaks natively; `auto` is a Cognia reviewer on top of `default`. */
export type ProtocolPermissionMode = Exclude<PermissionMode, "auto">

/** Position of each mode in {@link PERMISSION_MODES}, least authority first. */
export const PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = Object.freeze(
  Object.fromEntries(PERMISSION_MODES.map((mode, index) => [mode, index])) as Record<
    PermissionMode,
    number
  >
)

export function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" && Object.prototype.hasOwnProperty.call(PERMISSION_MODE_RANK, value)
  )
}

/** The mode with less authority; `undefined` stands for "no limit". */
export function meetPermissionMode<M extends PermissionMode>(a: M, b: M | undefined): M
export function meetPermissionMode<M extends PermissionMode>(a: M | undefined, b: M): M
export function meetPermissionMode<M extends PermissionMode>(
  a: M | undefined,
  b: M | undefined
): M | undefined
export function meetPermissionMode<M extends PermissionMode>(
  a: M | undefined,
  b: M | undefined
): M | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b
}

/** Whether `requested` carries more authority than `ceiling` allows. */
export function exceedsPermissionMode(ceiling: PermissionMode, requested: PermissionMode): boolean {
  return PERMISSION_MODE_RANK[requested] > PERMISSION_MODE_RANK[ceiling]
}

/**
 * Whether switching from `from` (absent: `default`) to `to` lets the agent do
 * more without asking than `default` does and more than it could before:
 * the switches a biometric gate or a confirmation guards.
 */
export function escalatesPermissionMode(
  from: PermissionMode | undefined,
  to: PermissionMode
): boolean {
  const floor = PERMISSION_MODE_RANK.default
  const before = Math.max(floor, PERMISSION_MODE_RANK[from ?? "default"])
  return PERMISSION_MODE_RANK[to] > before
}

/**
 * The most authority a protocol that speaks only `supported` can give without
 * exceeding `requested`: the highest supported mode at or below it, else the
 * lowest supported mode (never above the request when one exists below).
 */
export function clampPermissionModeTo<M extends PermissionMode>(
  requested: PermissionMode,
  supported: readonly M[]
): M | undefined {
  let best: M | undefined
  for (const mode of supported) {
    if (PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[requested]) continue
    if (best === undefined || PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[best]) best = mode
  }
  return best
}
