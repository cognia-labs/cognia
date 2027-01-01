/** What a paired device asks of this Host's Source Control window. */

import { z } from "zod"
import { getDb } from "@/lib/db/schema"
import { hostWorkspaceRegistrations } from "@/lib/files/allowed-roots-sync"
import { SOURCE_CONTROL_TOOLS } from "@/lib/git/capabilities"
import { gitTargetInside } from "@/lib/git/target"
import type { ModuleHostWriteCommandsModule } from "@/lib/modules/manifest-types"
import { detectPlatform } from "@/lib/platform/detect"
import { useProjectStore } from "@/stores/project/project-store"
import { receiveHandoff } from "./handoff"

const payloadSchema = z.object({
  workspaceId: z.string().min(1),
  relativePath: z
    .string()
    .refine(
      (path) => !/^([/\\]|[a-z]:)/i.test(path) && !path.split(/[/\\]/).includes(".."),
      "must stay inside the workspace"
    )
    .optional(),
  branch: z.string().min(1).optional(),
  file: z.object({ path: z.string().min(1), staged: z.boolean() }).optional(),
  tool: z.enum(SOURCE_CONTROL_TOOLS).optional(),
  callerDeviceId: z.string().optional(),
})

async function offerHandoff(payload: Record<string, unknown>): Promise<null> {
  // A headless Host installs the same arms and has no window to ask in.
  if (detectPlatform() !== "tauri") throw new Error("headless_host")
  const { workspaceId, relativePath, callerDeviceId, ...context } = payloadSchema.parse(payload)
  const workspace = hostWorkspaceRegistrations(useProjectStore.getState().projects).find(
    (candidate) => candidate.workspaceId === workspaceId
  )
  if (!workspace) throw new Error("this computer has no such workspace open")
  const device = callerDeviceId ? await getDb().pairedDevices.get(callerDeviceId) : undefined
  receiveHandoff({
    ...context,
    rootDir: relativePath ? gitTargetInside(workspace.path, relativePath) : workspace.path,
    workspace: workspace.displayName,
    device: device?.label ?? null,
  })
  return null
}

export const hostWriteCommands: ModuleHostWriteCommandsModule["hostWriteCommands"] = {
  source_control_handoff_offer: offerHandoff,
}
