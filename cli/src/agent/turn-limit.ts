/** The lowest of the turn limits that are set: each one may only tighten. */
export function lowestTurnLimit(...limits: Array<number | undefined>): number | undefined {
  const set = limits.filter((limit): limit is number => limit !== undefined && limit > 0)
  return set.length > 0 ? Math.min(...set) : undefined
}
