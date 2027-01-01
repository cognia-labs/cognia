import { isPartialTranscriptMessage, TRANSCRIPT_PARTIAL_METADATA_KEY } from "./partial-message"

describe("isPartialTranscriptMessage", () => {
  it("is true only for a row the timeline marked", () => {
    expect(
      isPartialTranscriptMessage({ metadata: { [TRANSCRIPT_PARTIAL_METADATA_KEY]: true } })
    ).toBe(true)
    expect(isPartialTranscriptMessage({ metadata: { createdAt: 1 } })).toBe(false)
    expect(isPartialTranscriptMessage({})).toBe(false)
  })
})
