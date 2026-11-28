/** @jest-environment node */
import {
  FAIL_CLOSED_FAILURE_PREFIX,
  MANAGED_FAILURE_PREFIX,
  applyFailureContract,
  fencedHookOutcome,
  hookFailure,
} from "./failure"
import type { HandlerPolicy } from "./types"

const USER: HandlerPolicy = { policyClass: "user", failClosed: false }
const MANAGED: HandlerPolicy = { policyClass: "managed", failClosed: false }
const FAIL_CLOSED: HandlerPolicy = { policyClass: "user", failClosed: true }

describe("hookFailure", () => {
  it("names each way a handler can fail to decide", () => {
    expect(hookFailure.timeout(5000)).toEqual({
      warning: "hook did not finish within 5000 ms",
      failure: "timeout",
    })
    expect(hookFailure.notStarted("ENOENT").warning).toBe("hook could not be started: ENOENT")
    expect(hookFailure.exit(1, "  oops ").warning).toBe("hook exited with code 1: oops")
    expect(hookFailure.exit(4).warning).toBe("hook exited with code 4")
    expect(hookFailure.crash("boom").warning).toBe("hook crashed: boom")
    expect(hookFailure.aborted().warning).toBe("hook was cancelled")
    expect(hookFailure.httpStatus(404).warning).toBe("hook endpoint answered HTTP 404")
    expect(hookFailure.network("refused").warning).toBe(
      "hook endpoint could not be reached: refused"
    )
    expect(hookFailure.invalid("no command").warning).toBe("hook entry is invalid: no command")
    expect(hookFailure.unavailable("plugin").warning).toBe(
      "hook type plugin cannot run on this runner"
    )
    expect(hookFailure.unavailable(undefined).warning).toBe(
      "hook type unknown cannot run on this runner"
    )
  })
})

describe("applyFailureContract", () => {
  const failed = hookFailure.timeout(100)

  it("only warns for a user entry", () => {
    expect(applyFailureContract(USER, failed)).toEqual(failed)
  })

  it("blocks a managed entry with the failure named", () => {
    expect(applyFailureContract(MANAGED, failed).block).toBe(
      `${MANAGED_FAILURE_PREFIX}: hook did not finish within 100 ms`
    )
  })

  it("blocks a failClosed entry with its own reason", () => {
    expect(applyFailureContract(FAIL_CLOSED, failed).block).toBe(
      `${FAIL_CLOSED_FAILURE_PREFIX}: hook did not finish within 100 ms`
    )
  })

  it("leaves an outcome that decided, or that already blocks, alone", () => {
    expect(applyFailureContract(MANAGED, { additionalContext: "ok" })).toEqual({
      additionalContext: "ok",
    })
    expect(applyFailureContract(MANAGED, { block: "own", warning: "w" }).block).toBe("own")
  })
})

describe("fencedHookOutcome", () => {
  it("denies a tool call whose guard could not be consulted", () => {
    const out = fencedHookOutcome("PreToolUse", "command")
    expect(out.block).toBe(
      "Hook command skipped: personal egress is fenced; the guard could not be consulted"
    )
    expect(out.failure).toBe("fenced")
  })

  it("only warns on other events, so the policy decides", () => {
    const out = fencedHookOutcome("Stop", "http")
    expect(out.block).toBeUndefined()
    expect(applyFailureContract(MANAGED, out).block).toBe(
      `${MANAGED_FAILURE_PREFIX}: Hook http skipped: personal egress is fenced`
    )
  })
})
