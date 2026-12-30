import { MemoryExtractionError } from "@cognia/memory/write"
import { isFinalUnreadableReply } from "./job-errors"

const unreadable = new MemoryExtractionError("extraction_parse_failed")

describe("isFinalUnreadableReply", () => {
  it("is true only once the attempts have run out", () => {
    expect(isFinalUnreadableReply({ attempt: 3, maxAttempts: 4 }, unreadable)).toBe(false)
    expect(isFinalUnreadableReply({ attempt: 4, maxAttempts: 4 }, unreadable)).toBe(true)
    // A row without its own limit has the queue's.
    expect(isFinalUnreadableReply({ attempt: 4 }, unreadable)).toBe(true)
    expect(isFinalUnreadableReply({}, unreadable)).toBe(false)
  })

  it("leaves the messages unread when the model never answered", () => {
    const attempts = { attempt: 4, maxAttempts: 4 }
    expect(
      isFinalUnreadableReply(attempts, new MemoryExtractionError("extraction_provider_failed"))
    ).toBe(false)
    expect(isFinalUnreadableReply(attempts, new Error("boom"))).toBe(false)
  })
})
