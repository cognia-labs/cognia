"use client"

import { Component, useEffect, type ErrorInfo, type ReactNode } from "react"
import { loggers } from "@cognia/logging"
import { installGlobalErrorHandlers } from "@cognia/logging/global-error-handlers"

interface RuntimeInitializerBoundaryProps {
  /** Human-readable identifier for crash logs. */
  name: string
  /** For one the person asked for: they have to hear that it is gone. */
  onFailed?: () => void
  children: ReactNode
}

interface RuntimeInitializerBoundaryState {
  failed: boolean
}

/**
 * Isolates a single non-critical background initializer, toaster or modal host
 * mounted in `AppRuntime` (`app/(app)/layout.tsx`).
 *
 * Because `AppRuntime` sits ABOVE `app/(app)/error.tsx`, an uncaught render
 * throw from any optional initializer (e.g. cursor effects, perf HUD, plugin
 * toasters, backup schedulers) would otherwise tear down the entire app layout
 * and dump the user onto the static-English `app/global-error.tsx` rescue page.
 * Wrapping leaf initializers here contains the failure and records it through
 * `loggers.app.error`.
 */
export class RuntimeInitializerBoundary extends Component<
  RuntimeInitializerBoundaryProps,
  RuntimeInitializerBoundaryState
> {
  state: RuntimeInitializerBoundaryState = { failed: false }

  static getDerivedStateFromError(): RuntimeInitializerBoundaryState {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    loggers.app.error(`runtime initializer "${this.props.name}" crashed`, error, {
      initializer: this.props.name,
      componentStack: info.componentStack ?? undefined,
    })
    this.props.onFailed?.()
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

/**
 * Arms `window.onerror` / `unhandledrejection` capture early — above
 * `AccountGate` and inside lightweight Tauri windows — closing the blind gap
 * between `startup-recovery.ts` detaching and `LoggerProvider` mounting after
 * account unlock. `installGlobalErrorHandlers` is idempotent.
 */
export function GlobalErrorCaptureInitializer(): null {
  useEffect(() => installGlobalErrorHandlers(), [])
  return null
}
