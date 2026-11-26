import {
  SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
  isSharedAttachmentUnavailablePart,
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
})
