import {
  SHARED_ATTACHMENT_PENDING_PART_TYPE,
  SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
  isSharedAttachmentPendingPart,
  isSharedAttachmentUnavailablePart,
  pendingUntilFetched,
  sharedAttachmentId,
  sharedAttachmentUnavailablePart,
} from "./shared-attachment-part"

describe("shared attachment parts", () => {
  it("reads the attachment id a file part names", () => {
    expect(sharedAttachmentId({ type: "file", url: "cognia://shared-attachment/att_1" })).toBe(
      "att_1"
    )
    expect(sharedAttachmentId({ type: "file", url: "cognia://shared-attachment/" })).toBeNull()
    expect(sharedAttachmentId({ type: "file", url: "data:text/plain;base64,aGk=" })).toBeNull()
    expect(sharedAttachmentId({ type: "text", url: "cognia://shared-attachment/att_1" })).toBeNull()
    expect(sharedAttachmentId(null)).toBeNull()
  })

  it("keeps the id, name and media type in the placeholder and nothing else", () => {
    const part = sharedAttachmentUnavailablePart("att_1", {
      filename: "notes.txt",
      mediaType: "text/plain",
    })
    expect(part).toEqual({
      type: SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
      data: { attachmentId: "att_1", filename: "notes.txt", mediaType: "text/plain" },
    })
    expect(sharedAttachmentUnavailablePart("att_2", { filename: "", mediaType: 3 })).toEqual({
      type: SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
      data: { attachmentId: "att_2" },
    })
  })

  it("recognises only well-formed placeholders", () => {
    expect(isSharedAttachmentUnavailablePart(sharedAttachmentUnavailablePart("att_1", {}))).toBe(
      true
    )
    expect(
      isSharedAttachmentUnavailablePart({
        type: SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
        data: { attachmentId: "" },
      })
    ).toBe(false)
    expect(isSharedAttachmentUnavailablePart({ type: "data-shared-withheld", data: {} })).toBe(
      false
    )
    expect(isSharedAttachmentUnavailablePart(undefined)).toBe(false)
  })

  it("keeps the published part inside the pending placeholder, other parts as they are", () => {
    const file = { type: "file", url: "cognia://shared-attachment/att_1", filename: "notes.txt" }
    const pending = pendingUntilFetched(file)
    expect(pending).toEqual({
      type: SHARED_ATTACHMENT_PENDING_PART_TYPE,
      data: { attachmentId: "att_1", file },
    })
    expect(isSharedAttachmentPendingPart(pending)).toBe(true)
    const text = { type: "text", text: "hi" }
    expect(pendingUntilFetched(text)).toBe(text)
  })

  it("does not take a placeholder that names another file for its own", () => {
    for (const part of [
      null,
      { type: SHARED_ATTACHMENT_PENDING_PART_TYPE },
      { type: SHARED_ATTACHMENT_PENDING_PART_TYPE, data: { attachmentId: "att_1" } },
      {
        type: SHARED_ATTACHMENT_PENDING_PART_TYPE,
        data: {
          attachmentId: "att_1",
          file: { type: "file", url: "cognia://shared-attachment/att_2" },
        },
      },
      sharedAttachmentUnavailablePart("att_1", {}),
    ]) {
      expect(isSharedAttachmentPendingPart(part)).toBe(false)
    }
  })
})
