/** @jest-environment node */
import { readFileSync } from "node:fs"
import { join } from "node:path"

jest.mock("./group-links", () => ({
  listConfirmedQQGroupLinks: jest.fn(async () => [{ unionGroupOpenId: "u" }]),
  findCandidateUnionGroups: jest.fn(async () => [{ conversationKey: "qq-official:b:g" }]),
  confirmQQGroupLink: jest.fn(async () => ({ unionGroupOpenId: "u" })),
  unlinkQQGroupLink: jest.fn(async () => false),
}))

import {
  confirmQQGroupLink,
  findCandidateUnionGroups,
  listConfirmedQQGroupLinks,
  unlinkQQGroupLink,
} from "./group-links"
import { qqOfficialContribution } from "./contribution"

describe("qqOfficialContribution", () => {
  const links = qqOfficialContribution.groupLinks!

  it("accepts reply stream controls only in direct chats", () => {
    const accepts = qqOfficialContribution.reply!.acceptsStreamControl!
    const ref = { platform: "qq-official", adapterId: "b" } as const
    expect(accepts({ ...ref, scene: "c2c" })).toBe(true)
    expect(accepts({ ...ref, scene: "group" })).toBe(false)
    expect(accepts(ref)).toBe(false)
  })

  it("serves qq-official and loads its group links only when asked", () => {
    expect(qqOfficialContribution.platform).toBe("qq-official")
    const source = readFileSync(join(__dirname, "contribution.ts"), "utf8")
    expect(source.match(/^import\s+(?!type\b)/gm)).toBeNull()
  })

  it("lists, finds, confirms and unlinks through the operator-confirmed link store", async () => {
    await expect(links.list("qq-official:a:g")).resolves.toEqual([{ unionGroupOpenId: "u" }])
    expect(listConfirmedQQGroupLinks).toHaveBeenCalledWith("qq-official:a:g")
    await expect(links.candidates("qq-official:a:g")).resolves.toEqual([
      { conversationKey: "qq-official:b:g" },
    ])
    expect(findCandidateUnionGroups).toHaveBeenCalledWith("qq-official:a:g")
    const input = {
      primaryConversationKey: "qq-official:a:g",
      linkedConversationKey: "qq-official:b:g",
      unionGroupOpenId: "u",
      confirmedBy: "operator",
    }
    await links.confirm(input)
    expect(confirmQQGroupLink).toHaveBeenCalledWith(input)
    await expect(links.unlink("qq-official:a:g", "qq-official:b:g")).resolves.toBe(false)
    expect(unlinkQQGroupLink).toHaveBeenCalledWith("qq-official:a:g", "qq-official:b:g")
  })
})
