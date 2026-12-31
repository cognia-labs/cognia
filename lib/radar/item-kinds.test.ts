import { isCommitment, isUnreadMail } from "./item-kinds"

it("separates what is owed from what was saved, and from mail nobody opened", () => {
  const sources = ["memory", "capture", "obligation", "external"] as const
  expect(sources.filter((source) => isCommitment({ source }))).toEqual(["obligation", "external"])
  const mail = { source: "external", kind: "external-email" } as const
  expect(isUnreadMail(mail)).toBe(true)
  expect(isCommitment(mail)).toBe(false)
  expect(isUnreadMail({ source: "external", kind: "external-task" })).toBe(false)
})
