// Process-manager status + allowlist checks (read-only).

import { z } from "zod"

import { toolError, toolText } from "../../kernel/result.ts"
import {
  listAllProcesses,
  formatProcess,
  isProgramAllowed,
  runningProcessIds,
} from "./inventory.ts"
import type { SessionBgShellRegistry } from "../../state/host-background-shells.ts"
import { tool, type ToolArgs } from "../../kernel/define.ts"

// ---- check_program_allowed -----------------------------------------------

const checkProgramAllowedShape = {
  program: z.string().min(1).describe("Program name (path basename)."),
}

async function execCheckProgramAllowed(args: ToolArgs<typeof checkProgramAllowedShape>) {
  return toolText({
    program: args.program,
    allowed: isProgramAllowed(args.program),
  })
}

export const checkProgramAllowedTool = tool(
  "check_program_allowed",
  "Check whether a program is on the allowlist for start_process.",
  checkProgramAllowedShape,
  execCheckProgramAllowed
)

// ---- get_process_manager_status ------------------------------------------

const getProcessManagerStatusShape = {}

async function execGetProcessManagerStatus(bgShells?: SessionBgShellRegistry) {
  try {
    const trackedPids = runningProcessIds((await bgShells?.list()) ?? [])
    return toolText({
      enabled: true,
      trackedCount: trackedPids.size,
      trackedPids: [...trackedPids],
      platform: process.platform,
    })
  } catch (err) {
    return toolError(err, "get_process_manager_status")
  }
}

export const getProcessManagerStatusTool = tool(
  "get_process_manager_status",
  "Report sidecar process-manager status: tracked PIDs and platform.",
  getProcessManagerStatusShape,
  () => execGetProcessManagerStatus()
)

// ---- get_tracked_processes -----------------------------------------------

const getTrackedProcessesShape = {
  includeDetails: z.boolean().default(true).describe("Include process details for tracked PIDs."),
}

async function execGetTrackedProcesses(
  args: ToolArgs<typeof getTrackedProcessesShape>,
  bgShells?: SessionBgShellRegistry
) {
  try {
    const trackedPids = runningProcessIds((await bgShells?.list()) ?? [])
    if (trackedPids.size === 0 || !args.includeDetails) {
      return toolText({ trackedCount: trackedPids.size, trackedPids: [...trackedPids] })
    }
    const all = await listAllProcesses()
    const matched = all.filter((p) => trackedPids.has(p.pid)).map(formatProcess)
    return toolText({
      trackedCount: trackedPids.size,
      trackedPids: [...trackedPids],
      processes: matched,
    })
  } catch (err) {
    return toolError(err, "get_tracked_processes")
  }
}

export const getTrackedProcessesTool = tool(
  "get_tracked_processes",
  "List running process IDs from this session's jobs, optionally with live details.",
  getTrackedProcessesShape,
  (args) => execGetTrackedProcesses(args)
)

export function createProcessManagerTools(bgShells?: SessionBgShellRegistry) {
  return [
    { ...getProcessManagerStatusTool, handler: () => execGetProcessManagerStatus(bgShells) },
    {
      ...getTrackedProcessesTool,
      handler: (args: ToolArgs<typeof getTrackedProcessesShape>) =>
        execGetTrackedProcesses(args, bgShells),
    },
  ] as const
}

export { execCheckProgramAllowed, execGetProcessManagerStatus, execGetTrackedProcesses }
