import {
  MeetingError,
  type AttendanceStatus,
  type CaptureStatus,
  type MeetingSession,
} from "./types"

/**
 * Exhaustive allowed transitions for attendance state.
 * Includes every reachable recovery/termination edge:
 * - `joining -> cancelled` only when no remote request was dispatched (`!joinDispatched`)
 * - `joining -> stopping` only after the dispatched join returned an exact leave target
 * - `waiting -> failed | left` when host denies lobby admission or meeting ends while waiting
 * - `join_unknown -> left | failed` when reconciliation proves remote absence / non-admission
 * - `leave_unconfirmed | needs_operator -> stopping` when retrying remote leave after recovery
 */
export const ALLOWED_ATTENDANCE_TRANSITIONS: Readonly<
  Record<AttendanceStatus, readonly AttendanceStatus[]>
> = {
  prepared: ["joining", "cancelled", "failed"],
  joining: ["waiting", "joined", "join_unknown", "cancelled", "failed", "stopping"],
  waiting: ["joined", "stopping", "needs_operator", "failed", "left"],
  joined: ["stopping", "needs_operator"],
  join_unknown: ["stopping", "needs_operator", "left", "failed"],
  stopping: ["left", "leave_unconfirmed", "needs_operator"],
  leave_unconfirmed: ["stopping", "left", "needs_operator"],
  needs_operator: ["stopping", "left"],
  left: [],
  cancelled: [],
  failed: [],
}

export const TERMINAL_ATTENDANCE: ReadonlySet<AttendanceStatus> = new Set([
  "left",
  "cancelled",
  "failed",
])

export const ACTIVE_OR_UNRESOLVED_ATTENDANCE: ReadonlySet<AttendanceStatus> = new Set([
  "joining",
  "waiting",
  "joined",
  "join_unknown",
  "stopping",
  "leave_unconfirmed",
  "needs_operator",
])

export const QUARANTINED_ATTENDANCE: ReadonlySet<AttendanceStatus> = new Set([
  "join_unknown",
  "leave_unconfirmed",
  "needs_operator",
])

export function isTerminalAttendance(status: AttendanceStatus): boolean {
  return TERMINAL_ATTENDANCE.has(status)
}

export function isQuarantinedAttendance(status: AttendanceStatus): boolean {
  return QUARANTINED_ATTENDANCE.has(status)
}

export function isActiveOrUnresolvedAttendance(status: AttendanceStatus): boolean {
  return ACTIVE_OR_UNRESOLVED_ATTENDANCE.has(status)
}

export function canTransitionAttendance(
  from: AttendanceStatus,
  to: AttendanceStatus,
  options: { joinDispatched?: boolean; instanceId?: string } = {}
): boolean {
  if (from === to) return true
  if (from === "joining" && to === "stopping") {
    return Boolean(options.joinDispatched && options.instanceId)
  }
  if (from === "joining" && to === "cancelled" && options.joinDispatched) {
    return false
  }
  return ALLOWED_ATTENDANCE_TRANSITIONS[from].includes(to)
}

export function assertAttendanceTransition(
  from: AttendanceStatus,
  to: AttendanceStatus,
  options: { joinDispatched?: boolean; instanceId?: string } = {}
): void {
  if (!canTransitionAttendance(from, to, options)) {
    throw new MeetingError(
      "revision-conflict",
      `Illegal attendance state transition: ${from} -> ${to}${
        from === "joining" && to === "cancelled" && options.joinDispatched
          ? " (remote join already dispatched; must enter join_unknown)"
          : ""
      }`
    )
  }
}

/**
 * Derive safe capture state after an attendance transition.
 * Capture NEVER claims attendance ended, and stopping/terminal attendance always stops capture.
 */
export function nextCaptureForAttendance(
  currentCapture: CaptureStatus,
  nextAttendance: AttendanceStatus
): CaptureStatus {
  if (
    nextAttendance === "stopping" ||
    nextAttendance === "left" ||
    nextAttendance === "leave_unconfirmed" ||
    nextAttendance === "needs_operator" ||
    nextAttendance === "cancelled" ||
    nextAttendance === "failed"
  ) {
    return currentCapture === "idle" ? "idle" : "stopped"
  }
  if (nextAttendance === "joined" && currentCapture === "idle") {
    return "catching-up"
  }
  return currentCapture
}

/**
 * Validate whether an incoming page commit can still write into `session`.
 * Implements the stop vs page-commit race fence inside the storage transaction.
 */
export function canCommitPageForGeneration(
  session: Pick<MeetingSession, "attendance" | "generation" | "capture">,
  expectedGeneration: number
): boolean {
  if (session.generation !== expectedGeneration) return false
  if (session.attendance !== "joined") return false
  if (session.capture === "stopped") return false
  return true
}
