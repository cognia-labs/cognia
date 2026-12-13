/**
 * @jest-environment jsdom
 */

import { render } from "@testing-library/react"

const stageMock = jest.fn()
const stagingOptionsMock = jest.fn()
jest.mock("@/hooks/chat/use-entity-mention-staging", () => ({
  useEntityMentionStaging: (opts: unknown) => {
    stagingOptionsMock(opts)
    return stageMock
  },
}))

import { ComposerReferenceHost } from "./composer-reference-host"
import { requestComposerReference } from "@/lib/chat/composer-reference-request"
import type { EntityMentionCandidate } from "@/lib/chat/mentions/entity-sources"

const candidate: EntityMentionCandidate = {
  entityKind: "memory",
  id: "mem_1",
  title: "Prefers pnpm",
  searchText: "prefers pnpm",
}

beforeEach(() => {
  stageMock.mockReset().mockResolvedValue(null)
  stagingOptionsMock.mockReset()
})

describe("ComposerReferenceHost", () => {
  it("renders nothing", () => {
    const { container } = render(<ComposerReferenceHost />)
    expect(container.firstChild).toBeNull()
  })

  // `sessionId: null` writes to the FOCUSED composer projection. A per-composer
  // subscription would stage the same reference into every open pane. `via`
  // tells telemetry the pick came through the palette request, not the `@` menu.
  it("stages into the focused composer, not a named one", () => {
    render(<ComposerReferenceHost />)
    expect(stagingOptionsMock).toHaveBeenCalledWith({ sessionId: null, via: "palette" })
  })

  // The draft is the one the requester pinned when the user confirmed, not the
  // one focused by the time the record has been read.
  it("stages a requested reference into the draft the request names", () => {
    render(<ComposerReferenceHost />)
    requestComposerReference(candidate, "s1")
    expect(stageMock).toHaveBeenCalledWith(candidate, { target: "s1" })
  })

  it("passes the welcome composer through as a null target", () => {
    render(<ComposerReferenceHost />)
    requestComposerReference(candidate, null)
    expect(stageMock).toHaveBeenCalledWith(candidate, { target: null })
  })

  it("stops listening once unmounted", () => {
    const { unmount } = render(<ComposerReferenceHost />)
    unmount()
    requestComposerReference(candidate, "s1")
    expect(stageMock).not.toHaveBeenCalled()
  })

  // `stageEntity` reports its own failures as toasts and resolves to null; a
  // rejection must not take the root mount down with it.
  it("survives a staging failure", () => {
    stageMock.mockRejectedValue(new Error("gone"))
    render(<ComposerReferenceHost />)
    expect(() => requestComposerReference(candidate, "s1")).not.toThrow()
  })
})
