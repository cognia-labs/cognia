jest.mock("./personal-visibility", () => ({
  preparePersonalHistory: jest.fn(),
}))

import type { UIMessage } from "ai"
import { preparePersonalHistory } from "./personal-visibility"
import {
  authorizeSessionMediaRead,
  collectMessageAssetIds,
  withheldSessionAssetIds,
} from "./session-media-visibility"

const mockPrepare = jest.mocked(preparePersonalHistory)

const privateMessage = {
  id: "m-private",
  role: "user",
  parts: [
    {
      type: "file",
      mediaType: "image/png",
      url: "cognia-media:secret123",
      extractedContent: { attachmentId: "att-secret" },
    },
    {
      type: "tool-video_generate",
      output: { jobId: "vjob_secret" },
    },
  ],
} as unknown as UIMessage

const publicMessage = {
  id: "m-public",
  role: "user",
  parts: [
    {
      type: "file",
      mediaType: "image/png",
      url: "cognia-media:public456",
      extractedContent: { attachmentId: "att-public" },
    },
  ],
} as unknown as UIMessage

beforeEach(() => {
  mockPrepare.mockReset()
})

describe("session-media-visibility (A06)", () => {
  it("collects attachment ids, video group ids, and generated video job assets", () => {
    const ids = collectMessageAssetIds([
      { type: "file", extractedContent: { attachmentId: "a1" } },
      { type: "file", videoAttachment: { groupId: "g1" } },
      { type: "tool-video_generate", output: { jobId: "vjob_9" } },
    ])
    expect([...ids].sort()).toEqual(["a1", "g1", "video-vjob_9"])
  })

  it("denies explicit media ref, asset id, and video job owned exclusively by withheld messages", async () => {
    mockPrepare.mockImplementation(async (_sessionId, messages) => ({
      messages: messages as never,
      visibilityDigest: "d",
      withheldMessageIds: messages.filter((m) => m.id === "m-private").map((m) => m.id),
      readers: [],
    }))

    await expect(
      authorizeSessionMediaRead(
        "s1",
        [privateMessage, publicMessage],
        { kind: "media", ref: "cognia-media:secret123" },
        { executionRunId: "run-other" }
      )
    ).resolves.toBe(false)

    await expect(
      authorizeSessionMediaRead(
        "s1",
        [privateMessage, publicMessage],
        { kind: "session-asset", assetId: "att-secret" },
        { executionRunId: "run-other" }
      )
    ).resolves.toBe(false)

    await expect(
      authorizeSessionMediaRead(
        "s1",
        [privateMessage, publicMessage],
        { kind: "video-job", jobId: "vjob_secret" },
        { executionRunId: "run-other" }
      )
    ).resolves.toBe(false)

    // Public media still passes and commits marks for the visible message.
    await expect(
      authorizeSessionMediaRead(
        "s1",
        [privateMessage, publicMessage],
        { kind: "media", ref: "cognia-media:public456" },
        { executionRunId: "run-other" }
      )
    ).resolves.toBe(true)
    expect(mockPrepare).toHaveBeenLastCalledWith("s1", [publicMessage], {
      executionRunId: "run-other",
      commitMarks: true,
    })
  })

  it("computes withheldSessionAssetIds without hiding public or shared-visible assets", async () => {
    mockPrepare.mockResolvedValueOnce({
      messages: [] as never,
      visibilityDigest: "d",
      withheldMessageIds: ["m-private"],
      readers: [],
    })
    const hidden = await withheldSessionAssetIds("s1", [privateMessage, publicMessage], {
      executionRunId: "run-other",
    })
    expect([...hidden].sort()).toEqual(["att-secret", "video-vjob_secret"])
  })
})
