/**
 * The CLI's hook config types.
 *
 * The shape is the one `settings.json` contract every runner reads, typed once
 * in `@cognia/plugin-contract/lib/claude/hooks` (ADR-0040, 2026-11-24
 * amendment, D11); the event list is the app's catalog. An untrusted file is
 * validated entry by entry where the scopes are combined (`@cognia/hooks-kernel`
 * `mergeHookLayers`), so a broken entry is skipped alone (F28).
 *
 * Reference: https://code.claude.com/docs/en/hooks
 */
import { HOOK_EVENTS } from "@/lib/ai/agent/execution/hooks/event-catalog"

export type {
  HookEvent,
  HookGroup,
  HookHandler,
  HooksConfig,
} from "@cognia/plugin-contract/lib/claude/hooks"
export { HOOK_EVENTS }
