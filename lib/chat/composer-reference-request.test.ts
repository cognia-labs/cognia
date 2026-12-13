/** @jest-environment jsdom */

import {
  COMPOSER_REFERENCE_REQUEST_EVENT,
  onComposerReferenceRequest,
  requestComposerReference,
} from "./composer-reference-request"
import type { EntityMentionCandidate } from "./mentions/entity-sources"

const candidate: EntityMentionCandidate = {
  entityKind: "memory",
  id: "mem_1",
  title: "Prefers pnpm",
  searchText: "prefers pnpm",
}

describe("composer reference request", () => {
  it("delivers the candidate and the draft it is for to a subscriber", () => {
    const handler = jest.fn()
    const off = onComposerReferenceRequest(handler)
    requestComposerReference(candidate, "s1")
    expect(handler).toHaveBeenCalledWith(candidate, "s1")
    off()
  })

  // The target is pinned by the requester before it awaits anything, so the
  // conversation the user switches to while it reads is not the one that gets
  // the chip.
  it("carries the welcome composer as a null target", () => {
    const handler = jest.fn()
    const off = onComposerReferenceRequest(handler)
    requestComposerReference(candidate, null)
    expect(handler).toHaveBeenCalledWith(candidate, null)
    off()
  })

  it("treats a missing or empty target as the welcome composer", () => {
    const handler = jest.fn()
    const off = onComposerReferenceRequest(handler)
    window.dispatchEvent(
      new CustomEvent(COMPOSER_REFERENCE_REQUEST_EVENT, { detail: { candidate, target: "" } })
    )
    window.dispatchEvent(
      new CustomEvent(COMPOSER_REFERENCE_REQUEST_EVENT, { detail: { candidate } })
    )
    expect(handler).toHaveBeenNthCalledWith(1, candidate, null)
    expect(handler).toHaveBeenNthCalledWith(2, candidate, null)
    off()
  })

  it("stops delivering after unsubscribe", () => {
    const handler = jest.fn()
    onComposerReferenceRequest(handler)()
    requestComposerReference(candidate, "s1")
    expect(handler).not.toHaveBeenCalled()
  })

  it("reaches every subscriber", () => {
    const a = jest.fn()
    const b = jest.fn()
    const offA = onComposerReferenceRequest(a)
    const offB = onComposerReferenceRequest(b)
    requestComposerReference(candidate, "s1")
    expect(a).toHaveBeenCalled()
    expect(b).toHaveBeenCalled()
    offA()
    offB()
  })

  // A malformed event must stage nothing rather than a chip with no identity,
  // which the user could not remove by recognising it.
  it.each([
    ["no detail", undefined],
    ["no candidate", {}],
    ["no id", { candidate: { entityKind: "memory", title: "x", searchText: "" } }],
    ["an empty id", { candidate: { entityKind: "memory", id: "", title: "x", searchText: "" } }],
    ["no kind", { candidate: { id: "mem_1", title: "x", searchText: "" } }],
  ])("ignores an event with %s", (_label, detail) => {
    const handler = jest.fn()
    const off = onComposerReferenceRequest(handler)
    window.dispatchEvent(new CustomEvent(COMPOSER_REFERENCE_REQUEST_EVENT, { detail }))
    expect(handler).not.toHaveBeenCalled()
    off()
  })
})
