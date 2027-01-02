import { PetCardBridgeError } from "./bridge"
import { createPetCardTranscriptSource } from "./transcript-source"

describe("createPetCardTranscriptSource", () => {
  it("asks the main window for timeline pages and turn details of the conversation", async () => {
    const request = jest.fn(async () => ({ items: [] }))
    const source = createPetCardTranscriptSource({
      request: request as never,
      subscribeRevision: () => () => {},
    })
    await source.timeline({ sessionId: "c", cursor: "k", limit: 3 })
    expect(request).toHaveBeenCalledWith("timeline", { conversationId: "c", cursor: "k", limit: 3 })
    await source.turnMessages({ sessionId: "c", turnKey: "t", revision: 2, detailRevision: 1 })
    expect(request).toHaveBeenLastCalledWith("turnMessages", {
      conversationId: "c",
      request: { turnKey: "t", revision: 2, detailRevision: 1 },
    })
    await source.locateMessage?.({ sessionId: "c", messageId: "m" })
    expect(request).toHaveBeenLastCalledWith("locateMessage", {
      conversationId: "c",
      messageId: "m",
    })
    await expect(source.capabilities()).resolves.toMatchObject({
      mediaVariants: ["thumbnail", "canonical"],
    })
  })

  it("rethrows a refused read as the transcript protocol's coded error", async () => {
    const source = createPetCardTranscriptSource({
      request: (async () => {
        throw new PetCardBridgeError("transcript", "TURN_NOT_FOUND")
      }) as never,
      subscribeRevision: () => () => {},
    })
    await expect(source.timeline({ sessionId: "c" })).rejects.toMatchObject({
      code: "TURN_NOT_FOUND",
    })
    const other = createPetCardTranscriptSource({
      request: (async () => {
        throw new PetCardBridgeError("timeout")
      }) as never,
      subscribeRevision: () => () => {},
    })
    await expect(
      other.turnMessages({ sessionId: "c", turnKey: "t", revision: 1, detailRevision: 1 })
    ).rejects.toMatchObject({ code: "timeout" })
  })

  it("reports each new revision of its own conversation once", () => {
    let emit: (conversationId: string, revision: number) => void = () => {}
    const source = createPetCardTranscriptSource({
      request: jest.fn() as never,
      subscribeRevision: (listener) => {
        emit = listener
        return () => {}
      },
    })
    const seen: number[] = []
    source.subscribeRevision!("c", (revision) => seen.push(revision))
    emit("c", 1)
    emit("c", 1)
    emit("other", 5)
    emit("c", 2)
    expect(seen).toEqual([1, 2])
  })
})
