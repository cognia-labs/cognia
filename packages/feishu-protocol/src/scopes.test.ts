import {
  LARK_DOC_COMMENT_WRITE_SCOPES,
  LARK_DOC_READ_SCOPES,
  LARK_SENDAS_SCOPES,
  hasLarkCommentCreateScope,
  hasLarkCommentReadScope,
  hasLarkCommentReplyScope,
  hasLarkCommentResolveScope,
  hasLarkDocumentSearchScope,
  mergeLarkScopes,
} from "./scopes"

it("requests read-only document scopes and distinguishes search grants from IM-only grants", () => {
  expect(LARK_DOC_READ_SCOPES.split(" ").every((scope) => /:read(?:only)?$/.test(scope))).toBe(true)
  expect(LARK_DOC_READ_SCOPES.split(" ")).toContain("search:docs:read")
  expect(hasLarkDocumentSearchScope(["drive:drive:readonly"])).toBe(false)
  expect(hasLarkDocumentSearchScope(["drive:drive.search:readonly"])).toBe(false)
  expect(hasLarkDocumentSearchScope(["drive:drive"])).toBe(false)
  expect(hasLarkDocumentSearchScope(LARK_SENDAS_SCOPES.split(" "))).toBe(false)
  expect(hasLarkDocumentSearchScope(LARK_DOC_READ_SCOPES.split(" "))).toBe(true)
  expect(hasLarkDocumentSearchScope(["search:docs:read"])).toBe(true)
})

it("distinguishes Feishu comment read, create, reply, and resolve scopes", () => {
  const readOnly = LARK_DOC_READ_SCOPES.split(" ")
  const commentWrite = LARK_DOC_COMMENT_WRITE_SCOPES.split(" ")
  expect(hasLarkCommentReadScope(readOnly)).toBe(true)
  expect(hasLarkCommentReplyScope(readOnly)).toBe(true)
  expect(hasLarkCommentResolveScope(readOnly)).toBe(true)
  // `create_v2` requires explicit comment create/write_only scope, not `drive:drive:readonly`.
  expect(hasLarkCommentCreateScope(readOnly)).toBe(false)
  expect(hasLarkCommentCreateScope(commentWrite)).toBe(true)
  expect(hasLarkCommentReadScope(commentWrite)).toBe(true)
  expect(hasLarkCommentReplyScope(commentWrite)).toBe(true)
  expect(hasLarkCommentResolveScope(commentWrite)).toBe(true)
  expect(hasLarkCommentReadScope(LARK_SENDAS_SCOPES.split(" "))).toBe(false)
})

describe("mergeLarkScopes", () => {
  it("joins groups, drops repeats and blanks, and keeps first-seen order", () => {
    expect(
      mergeLarkScopes("offline_access im:message", undefined, " task:task:read  im:message ")
    ).toBe("offline_access im:message task:task:read")
    expect(mergeLarkScopes()).toBe("")
  })
})
