// Foreground captures and session-owned tools share the same group identity.
export {
  createProcessGroup,
  trackChildProcessGroup,
  type ProcessGroup,
} from "../../platform/process/process-group.ts"
