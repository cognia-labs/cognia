/** @jest-environment node */
import {
  KNOWN_HOOK_EVENTS,
  type HookGroup as KernelHookGroup,
  type HookHandler as KernelHookHandler,
  type HooksConfig as KernelHooksConfig,
} from "@cognia/hooks-kernel"

import { HOOK_EVENTS } from "./event-catalog"
import type { HookGroup, HookHandler, HooksConfig } from "./types"

/**
 * The authored `settings.json` types (plugin-contract) must stay readable by
 * the kernel every runner shares (ADR-0040, 2026-11-24 amendment, D11): a
 * field the contract adds that the kernel's open records cannot hold fails
 * `pnpm typecheck` here rather than surfacing as a cast at a call site.
 */
type Assignable<From, To> = [From] extends [To] ? true : false
const handlerFits: Assignable<HookHandler, KernelHookHandler> = true
const groupFits: Assignable<HookGroup, KernelHookGroup> = true
const configFits: Assignable<Required<HooksConfig>[keyof HooksConfig], KernelHooksConfig[string]> =
  true

describe("hook kernel types", () => {
  it("accept every authored settings shape", () => {
    expect([handlerFits, groupFits, configFits]).toEqual([true, true, true])
  })

  // The merge skips an event it does not know (`unknown-event`), so the
  // kernel's list must be exactly the catalog the settings UI offers.
  it("know exactly the events the catalog lists", () => {
    expect([...KNOWN_HOOK_EVENTS].sort()).toEqual([...HOOK_EVENTS].sort())
  })
})
