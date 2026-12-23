import { isStrongEntityTag, parseEntityTag, sameEntityTag } from "./entity-tag"

it("keeps a tag as the server wrote it and quotes a bare one", () => {
  expect(parseEntityTag(' "abc" ')).toBe('"abc"')
  expect(parseEntityTag('W/"abc"')).toBe('W/"abc"')
  expect(parseEntityTag("abc")).toBe('"abc"')
  expect(parseEntityTag("")).toBeUndefined()
  expect(parseEntityTag(null)).toBeUndefined()
})

it("tells a strong tag from a weak one", () => {
  expect(isStrongEntityTag('"abc"')).toBe(true)
  expect(isStrongEntityTag('W/"abc"')).toBe(false)
})

it("recognises the same version behind a weak and a strong spelling", () => {
  expect(sameEntityTag('W/"abc"', '"abc"')).toBe(true)
  expect(sameEntityTag('"abc"', '"abd"')).toBe(false)
})
