/**
 * The SSH host watch as a desktop module runtime (ADR-0082, 2026-12-17
 * amendment): a Squad run in a lightweight SSH workspace that parked waiting
 * for its host resumes once the host answers again and the folder is still
 * trusted, whatever screen is open. One owner per process, as every renderer
 * runtime; the work is `startSshSquadHostWatch`.
 */

import type { RendererRuntimeContext } from "@/lib/modules/manifest-types"

export async function start(ctx: Pick<RendererRuntimeContext, "log">): Promise<() => void> {
  const [{ startSshSquadHostWatch }, { onRemoteTrustChange }, { detectHostProfile }] =
    await Promise.all([
      import("@/lib/squads/squad/ssh-squad-resume"),
      import("@/lib/workspace/remote-trust"),
      import("@/lib/platform/capabilities"),
    ])
  return startSshSquadHostWatch({
    hostProfile: detectHostProfile(),
    log: ctx.log,
    onTrustChange: onRemoteTrustChange,
  })
}
