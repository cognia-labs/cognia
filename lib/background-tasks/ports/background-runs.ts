import type { BackgroundRunsPort } from "@/types/modules/ports/background-runs"
import { settleWaitingRendererBackgroundRun } from "../renderer-subagent-registry"

// The background-tasks module's `background-runs` provider: the renderer
// registry of background runs, which the kernel's child-run launcher keeps in
// step with a parked external job that settled.
export const port: BackgroundRunsPort = {
  settleWaiting: (runId, settlement) => settleWaitingRendererBackgroundRun(runId, settlement),
}
