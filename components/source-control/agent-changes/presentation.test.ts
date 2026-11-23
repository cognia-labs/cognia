import {
  changesetActions,
  integrationReasonKey,
  reviewReasonKey,
  REVIEW_REASON_KEYS,
  INTEGRATION_REASON_KEYS,
} from "./presentation"
import type { ChangesetState } from "@/lib/scm/types"
import en from "@/i18n/messages/en/agentChanges.json"
import zh from "@/i18n/messages/zh-CN/agentChanges.json"

it("maps known review reasons and policy codes, with a safe fallback", () => {
  for (const [code, key] of Object.entries(REVIEW_REASON_KEYS))
    expect(reviewReasonKey(code)).toBe(key)
  expect(reviewReasonKey("reviewPolicyInvalid")).toBe("reasons.reviewPolicyInvalid")
  expect(reviewReasonKey("reviewPolicyInvalid:badProfile")).toBe("reasons.reviewPolicyInvalid")
  expect(reviewReasonKey("futureReason")).toBe("reasons.unknown")
  expect(reviewReasonKey("toString")).toBe("reasons.unknown")
})

// The reason keys are built at runtime, so lint:i18n never sees them: a code
// without a string in either locale would render as a raw identifier.
it("has a string in both locales for every review reason", () => {
  const lookup = (messages: unknown, key: string) =>
    key
      .split(".")
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messages)
  for (const key of [...Object.values(REVIEW_REASON_KEYS), "reasons.unknown"]) {
    expect([key, typeof lookup(en, key)]).toEqual([key, "string"])
    expect([key, typeof lookup(zh, key)]).toEqual([key, "string"])
  }
  expect(reviewReasonKey("reviewAgentUnavailable:instructionsWithheld")).toBe(
    "reasons.instructionsWithheld"
  )
})

it("translates every integration refusal and unknown codes", () => {
  for (const [code, key] of Object.entries(INTEGRATION_REASON_KEYS))
    expect(integrationReasonKey(code)).toBe(key)
  expect(integrationReasonKey("future")).toBe("integrationReasons.unknown")
})

it.each<ChangesetState>([
  "draft",
  "ready",
  "approved",
  "changesRequested",
  "queued",
  "integrating",
  "merged",
  "conflicted",
  "failed",
  "rolledBack",
  "abandoned",
])("mirrors host action states for %s", (state) => {
  const allowed = changesetActions(state)
  expect(allowed.select).toBe(["approved", "queued"].includes(state))
  expect(allowed.review).toBe(["draft", "ready", "approved", "changesRequested"].includes(state))
  expect(allowed.approve).toBe(["ready", "approved", "changesRequested"].includes(state))
  expect(allowed.requestChanges).toBe(allowed.approve)
  expect(allowed.abandon).toBe(
    !["integrating", "merged", "rolledBack", "abandoned"].includes(state)
  )
})
