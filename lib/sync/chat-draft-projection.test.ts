import type { ChatDraftRow, DraftAttachmentMeta } from "@/lib/db/chat-drafts"
import { deviceLocalDraftFields, rejoinDraftAttachments } from "./chat-draft-projection"

const pdf = { name: "report.pdf", mediaType: "application/pdf", size: 4 }

function local(hash: string | undefined, marker: number): DraftAttachmentMeta {
  return { ...pdf, ...(hash ? { hash } : {}), bytes: new Uint8Array([marker]) }
}

describe("rejoinDraftAttachments", () => {
  it("gives each of two same-name, same-size files its own bytes (F20)", () => {
    const joined = rejoinDraftAttachments(
      [
        { ...pdf, hash: "bbb" },
        { ...pdf, hash: "aaa" },
      ],
      [local("aaa", 1), local("bbb", 2)]
    )
    expect(joined.map((file) => [file.hash, (file as DraftAttachmentMeta).bytes?.[0]])).toEqual([
      ["bbb", 2],
      ["aaa", 1],
    ])
  })

  it("uses a local file at most once when the references carry no hash", () => {
    const joined = rejoinDraftAttachments(
      [pdf, pdf, pdf],
      [local(undefined, 1), local(undefined, 2)]
    )
    expect(joined.map((file) => (file as DraftAttachmentMeta).bytes?.[0])).toEqual([
      1,
      2,
      undefined,
    ])
  })

  it("never joins a file whose hash differs", () => {
    const joined = rejoinDraftAttachments([{ ...pdf, hash: "ccc" }], [local("aaa", 1)])
    expect(joined).toEqual([{ ...pdf, hash: "ccc" }])
  })

  it("lets a hash match claim a file before a name-and-size guess does", () => {
    const joined = rejoinDraftAttachments([pdf, { ...pdf, hash: "aaa" }], [local("aaa", 1)])
    expect(joined.map((file) => (file as DraftAttachmentMeta).bytes?.[0])).toEqual([undefined, 1])
  })

  it("keeps a reference with no local counterpart as metadata only", () => {
    expect(rejoinDraftAttachments([{ ...pdf, size: 9 }], [local(undefined, 1)])).toEqual([
      { ...pdf, size: 9 },
    ])
    expect(rejoinDraftAttachments([pdf], undefined)).toEqual([pdf])
  })
})

describe("deviceLocalDraftFields", () => {
  const row: ChatDraftRow = {
    sessionId: "s",
    text: "a svenstaro/genact [Pasted 6 lines #1] [Pasted 3 lines #2]",
    updatedAt: 1,
    templateBinding: { templateId: "t", version: "1", params: {}, insertedAt: 1 },
    foldedLinks: { "svenstaro/genact": "https://github.com/svenstaro/genact", gone: "https://x" },
    pastedBlocks: { "[Pasted 6 lines #1]": "six", "[Pasted 3 lines #2]": "three" },
    contextSelections: [
      { kind: "memory" } as unknown as NonNullable<ChatDraftRow["contextSelections"]>[number],
    ],
  }

  it("keeps what the wire never carried, pruned to the keys the new text holds (F21)", () => {
    expect(deviceLocalDraftFields(row, "a svenstaro/genact [Pasted 3 lines #2]")).toEqual({
      templateBinding: row.templateBinding,
      foldedLinks: { "svenstaro/genact": "https://github.com/svenstaro/genact" },
      pastedBlocks: { "[Pasted 3 lines #2]": "three" },
      contextSelections: row.contextSelections,
    })
  })

  it("drops a map whose keys the new text no longer holds", () => {
    expect(
      deviceLocalDraftFields({ ...row, templateBinding: undefined, contextSelections: [] }, "")
    ).toEqual({})
  })

  it("has nothing to keep without a row", () => {
    expect(deviceLocalDraftFields(undefined, "text")).toEqual({})
  })
})
