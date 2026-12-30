interface SourcePoll<T> {
  intervalMs: number
  maxInFlight?: 1 | 2
  read(): Promise<T>
  next(value: T): void
  error?(error: unknown): void
}

export function startSourcePoll<T>({
  intervalMs,
  maxInFlight = 1,
  read,
  next,
  error,
}: SourcePoll<T>) {
  const pending = new Set<number>()
  let issued = 0
  let completed = 0
  let stopped = false

  function accept(id: number) {
    if (!pending.delete(id) || id <= completed) return false
    completed = id
    return true
  }

  async function poll() {
    if (stopped || pending.size >= maxInFlight) return
    const id = ++issued
    pending.add(id)
    let value: T
    try {
      value = await read()
    } catch (cause) {
      if (accept(id)) error?.(cause)
      return
    }
    if (accept(id)) next(value)
  }

  void poll()
  const timer = intervalMs > 0 ? setInterval(poll, intervalMs) : undefined
  return {
    refresh() {
      pending.clear()
      void poll()
    },
    publish(value: T) {
      pending.clear()
      if (!stopped) next(value)
    },
    unsubscribe() {
      stopped = true
      pending.clear()
      clearInterval(timer)
    },
  }
}
