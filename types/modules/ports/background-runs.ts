// The `background-runs` capability port (ADR-0249, ADR-0250 §14): this
// realm's in-memory registry of background agent runs. The background-tasks
// module provides it (`lib/background-tasks/ports/background-runs.ts`). The
// kernel's child-run launcher settles a waiting run through it when the
// parked external job that run waits on settles, so the kernel does not
// import the module. With no provider there is no registry to keep in step:
// the durable outbox row the launcher settles first is the record.

/** How a parked external job ended, as the waiting run should record it. */
export interface BackgroundRunSettlement {
  status: "done" | "error"
  resultText?: string
  error?: string
  interrupted?: boolean
}

export interface BackgroundRunsPort {
  /**
   * Settle the run `runId` that waits on a parked external job. `false` when
   * no run of that id is waiting in this realm.
   */
  settleWaiting(runId: string, settlement: BackgroundRunSettlement): boolean
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "background-runs": BackgroundRunsPort
  }
}
