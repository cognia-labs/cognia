"use client"

import { useSyncExternalStore, type ComponentType } from "react"

import { yieldToMain } from "@/lib/utils/yield-to-main"

interface LoadState<Props> {
  component?: ComponentType<Props>
  /** Wrapped, so a rejection without a reason is a failure too. */
  failure?: { cause: unknown }
}

/**
 * A code-split part of the first screen, drawn as soon as its chunk arrives.
 *
 * `next/dynamic` reveals through Suspense, and React holds a finished reveal
 * back until 300 ms after the last fallback it drew. On the way to the first
 * screen every start waited that long, with the chunk already there. This one
 * draws through a store update, which React never holds back. Keep
 * `next/dynamic` for parts that open later: there the pause avoids flicker.
 *
 * A chunk that cannot be loaded throws to the error boundary above, and a
 * retry from there asks for it again.
 *
 * `load` is `typeof window !== "undefined" && (() => import(…))`: the bundler
 * then leaves the part out of the server build, as `ssr: false` does. The
 * server renders `Loading`.
 */
export function loadedComponent<Props extends object>(
  load: false | (() => Promise<ComponentType<Props>>),
  Loading?: ComponentType
): ComponentType<Props> {
  const pending: LoadState<Props> = {}
  let state = pending
  let loading = false
  const listeners = new Set<() => void>()

  const settle = (next: LoadState<Props>) => {
    loading = false
    state = next
    for (const listener of listeners) listener()
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    if (load && !state.component && !loading) {
      loading = true
      void load().then(
        async (component) => {
          // A task of its own. Code that was there already would be drawn
          // together with the providers above it, in one long block.
          await yieldToMain()
          settle({ component })
        },
        (cause: unknown) => settle({ failure: { cause } })
      )
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && state.failure) state = pending
    }
  }

  return function LoadedComponent(props: Props) {
    const { component: Component, failure } = useSyncExternalStore(
      subscribe,
      () => state,
      () => pending
    )
    if (failure) throw failure.cause
    if (Component) return <Component {...props} />
    return Loading ? <Loading /> : null
  }
}
