// Assembler for the `process` builtin category — list/query/manage processes.
//
// Tools are emitted in the FIXED order of PROCESS_TOOL_NAMES (prompt-cache
// stability). New tools are APPENDED.

import {
  listProcessesTool,
  getProcessTool,
  searchProcessesTool,
  topMemoryProcessesTool,
  execListProcesses,
  execGetProcess,
  execSearchProcesses,
  execTopMemoryProcesses,
} from "./query.ts"
import {
  checkProgramAllowedTool,
  createProcessManagerTools,
  execCheckProgramAllowed,
  execGetProcessManagerStatus,
  execGetTrackedProcesses,
} from "./manager.ts"
import {
  createStartProcessTool,
  createTerminateProcessTool,
  execStartProcess,
  execTerminateProcess,
} from "./lifecycle.ts"
import type { ProcessToolContext } from "./lifecycle.ts"
import {
  parsePosixPs,
  parseWindowsCsv,
  parseCsvRow,
  isProgramAllowed,
  formatProcess,
  pickField,
  compareBy,
} from "./inventory.ts"

/** Fixed registration order — do not reorder (prompt-cache stability). */
export const PROCESS_TOOL_NAMES = Object.freeze([
  "list_processes",
  "get_process",
  "search_processes",
  "top_memory_processes",
  "check_program_allowed",
  "get_process_manager_status",
  "get_tracked_processes",
  "start_process",
  "terminate_process",
])

/** Inventory, process starts and stops share one executor's supervisor. */
export function createProcessTools(ctx: ProcessToolContext = {}) {
  return assertOrder([
    listProcessesTool,
    getProcessTool,
    searchProcessesTool,
    topMemoryProcessesTool,
    checkProgramAllowedTool,
    ...createProcessManagerTools(ctx.bgShells),
    createStartProcessTool(ctx),
    createTerminateProcessTool(ctx),
  ])
}

/** Defensive: the emitted order must match the public constant. */
function assertOrder<T extends { name: string }>(tools: T[]): T[] {
  for (let i = 0; i < tools.length; i++) {
    if (tools[i]!.name !== PROCESS_TOOL_NAMES[i]) {
      throw new Error(
        `process tool order drift: expected ${PROCESS_TOOL_NAMES[i]}, got ${tools[i]!.name}`
      )
    }
  }
  return tools
}

export const processTools = createProcessTools()

export const __testExports = {
  execListProcesses,
  execGetProcess,
  execSearchProcesses,
  execTopMemoryProcesses,
  execCheckProgramAllowed,
  execGetProcessManagerStatus,
  execGetTrackedProcesses,
  execStartProcess,
  execTerminateProcess,
  parsePosixPs,
  parseWindowsCsv,
  parseCsvRow,
  isProgramAllowed,
  formatProcess,
  pickField,
  compareBy,
}
