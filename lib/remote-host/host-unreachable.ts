import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { CompanionApiError } from "@/lib/tauri/companion-auth"
import { CompanionError } from "@/lib/tauri/transport-companion"
import { RtcCarrierError } from "@/lib/tauri/transport-rtc"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const NON_UNREACHABLE_CODE_OR_MESSAGE =
  /\b(admin_lease_required|admin_lease_invalid|admin_lease_expired|forbidden|unauthorized|permission_denied|device_revoked|step_up_required|host_consent_required|host_surface_forbidden|policy_denied|scheduled_task_still_running|scheduled_task_ledger_changed|ownership_conflict|item_id_conflict|invalid_params|bad_request)\b/i

const UNREACHABLE_MESSAGE =
  /\b(offline|unreachable|no route|timed out|timeout|econnrefused|enotfound|etimedout|ehostunreach|enetunreach|network|failed to fetch|socket closed|channel closed|was closed|not connected|host_offline|host_unreachable|relay dropped|relay unavailable|datachannel not open|connection closing|not the host this app is connected to|connection changed|is not paired|is not configured|credential is unavailable)\b/i

/**
 * Narrowly classify whether a take-back error indicates the paired host could
 * not be reached, as opposed to an explicit authorization, lease, consent, or
 * stop-confirmation refusal from a reachable host (W03).
 */
export function isHostUnreachableError(error: unknown): boolean {
  if (error instanceof HostConsentRequiredError) return false
  if (NON_UNREACHABLE_CODE_OR_MESSAGE.test(errorText(error))) return false
  if (error instanceof CompanionApiError) {
    return [502, 503, 504].includes(error.status)
  }
  if (error instanceof CompanionError) {
    const code = error.code.toLowerCase()
    if (
      code === "network" ||
      code === "timeout" ||
      code === "offline" ||
      code === "unreachable" ||
      code === "host_offline" ||
      code === "host_unreachable"
    ) {
      return true
    }
    if (
      error.retryable &&
      (code === "server_error" || code === "http_502" || code === "http_503" || code === "http_504")
    ) {
      return true
    }
    return false
  }
  if (error instanceof RtcCarrierError) return true
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : ""
  const text = `${code} ${errorText(error)}`
  if (NON_UNREACHABLE_CODE_OR_MESSAGE.test(text)) return false
  return UNREACHABLE_MESSAGE.test(text)
}
