/** @jest-environment node */
jest.mock("./adapters/qq-official/group-links", () => ({
  listConfirmedQQGroupLinks: jest.fn(async () => []),
  findCandidateUnionGroups: jest.fn(async () => []),
  confirmQQGroupLink: jest.fn(async () => ({ unionGroupOpenId: "u" })),
  unlinkQQGroupLink: jest.fn(async () => true),
}))

import {
  confirmQQGroupLink,
  findCandidateUnionGroups,
  listConfirmedQQGroupLinks,
  unlinkQQGroupLink,
} from "./adapters/qq-official/group-links"
import { connectorGroupLinks } from "./group-links"

describe("connectorGroupLinks", () => {
  it("answers through the QQ Official contribution", async () => {
    const links = connectorGroupLinks("qq-official")
    expect(links).toBeDefined()
    await links!.candidates("qq-official:a:g1")
    expect(findCandidateUnionGroups).toHaveBeenCalledWith("qq-official:a:g1")
    await links!.list("qq-official:a:g1")
    expect(listConfirmedQQGroupLinks).toHaveBeenCalledWith("qq-official:a:g1")
    const input = {
      primaryConversationKey: "qq-official:a:g1",
      linkedConversationKey: "qq-official:b:g2",
      unionGroupOpenId: "u",
      confirmedBy: "operator",
    }
    await links!.confirm(input)
    expect(confirmQQGroupLink).toHaveBeenCalledWith(input)
    await expect(links!.unlink("qq-official:a:g1", "qq-official:b:g2")).resolves.toBe(true)
    expect(unlinkQQGroupLink).toHaveBeenCalledWith("qq-official:a:g1", "qq-official:b:g2")
  })

  it("offers none for a platform without group links, or no platform", () => {
    expect(connectorGroupLinks("telegram")).toBeUndefined()
    expect(connectorGroupLinks("lark")).toBeUndefined()
    expect(connectorGroupLinks(undefined)).toBeUndefined()
  })
})
