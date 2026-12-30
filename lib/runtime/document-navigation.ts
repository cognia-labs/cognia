interface DocumentNavigation {
  signal: AbortSignal
  wait(signal?: AbortSignal, remaining?: () => number): Promise<void> | undefined
}

const navigationByOwner = new WeakMap<Window, DocumentNavigation>()

export function getDocumentNavigation(): DocumentNavigation | undefined {
  const owner = globalThis.window
  if (!owner?.addEventListener) return
  const existing = navigationByOwner.get(owner)
  if (existing) return existing

  const lifetime = new AbortController()
  const { signal } = lifetime
  const waiting = new Set<() => void>()
  let paused = false
  let frame: number | undefined

  const resume = () => {
    paused = false
    frame = undefined
    for (const wake of waiting) wake()
  }
  const leaving = () => {
    if (paused) return
    paused = true
    // WebKit blocks fetch before pagehide. An abandoned navigation (including
    // HTTP 204) resumes rendering the same page without firing pageshow.
    frame = owner.requestAnimationFrame(resume)
  }
  const hide = (event: PageTransitionEvent) => {
    if (frame !== undefined) owner.cancelAnimationFrame(frame)
    frame = undefined
    if (event.persisted) {
      paused = true
      return
    }
    lifetime.abort()
    resume()
  }
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) resume()
  }
  owner.addEventListener("beforeunload", leaving, { signal })
  owner.addEventListener("pagehide", hide, { signal })
  owner.addEventListener("pageshow", show, { signal })

  const navigation: DocumentNavigation = {
    signal,
    wait(caller, remaining) {
      caller?.throwIfAborted()
      signal.throwIfAborted()
      if (!paused) return
      return new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const settle = (expired: boolean) => {
          waiting.delete(wake)
          caller?.removeEventListener("abort", wake)
          if (timer !== undefined) clearTimeout(timer)
          if (caller?.aborted) reject(caller.reason)
          else if (signal.aborted) reject(signal.reason)
          else if (expired) reject(new DOMException("Request timed out", "TimeoutError"))
          else resolve()
        }
        const wake = () => settle(remaining?.() === 0)
        waiting.add(wake)
        caller?.addEventListener("abort", wake, { once: true })
        if (remaining) timer = setTimeout(() => settle(true), remaining())
      })
    },
  }
  navigationByOwner.set(owner, navigation)
  return navigation
}
