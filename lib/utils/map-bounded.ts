/**
 * Map `items` through `fn` with at most `limit` invocations in flight,
 * preserving input order in the result. `limit <= 0` behaves as 1 (serial).
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const lanes = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (!failed && next < items.length) {
        const index = next
        next += 1
        try {
          out[index] = await fn(items[index], index)
        } catch (error) {
          failed = true
          throw error
        }
      }
    })
  )
  return out
}
