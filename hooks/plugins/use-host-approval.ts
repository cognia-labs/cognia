"use client"

/**
 * A step on another Host that may first need a person there to approve this
 * device (ADR-0153). The step is kept, and "continue" runs all of it again.
 */

import { useCallback, useState } from "react"

import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

export interface HostApproval {
  /** `work` handles its own result. Any other failure goes to `onError`. */
  run: (work: () => Promise<void>, onError: (error: unknown) => void) => Promise<void>
  busy: boolean
  /** Set while the Host waits. `code` is what the person there compares. */
  waiting: { code: string | null; again: () => void } | null
  /** Give the waiting step up, such as when another Host was selected. */
  clear: () => void
}

export function useHostApproval(): HostApproval {
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState<HostApproval["waiting"]>(null)

  const run = useCallback<HostApproval["run"]>(async function step(work, onError) {
    setBusy(true)
    setWaiting(null)
    try {
      await work()
    } catch (error) {
      if (error instanceof HostConsentRequiredError) {
        setWaiting({ code: error.consentCode, again: () => void step(work, onError) })
      } else {
        onError(error)
      }
    } finally {
      setBusy(false)
    }
  }, [])
  const clear = useCallback(() => setWaiting(null), [])
  return { run, busy, waiting, clear }
}
