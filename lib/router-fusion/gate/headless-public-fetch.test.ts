import { getHeadlessPublicFetch, registerHeadlessPublicFetch } from "./headless-public-fetch"

it("keeps only the current headless transport and supports unregistering it", () => {
  const first = jest.fn()
  const replacement = jest.fn()
  expect(getHeadlessPublicFetch()).toBeNull()
  registerHeadlessPublicFetch(first)
  expect(getHeadlessPublicFetch()).toBe(first)
  registerHeadlessPublicFetch(replacement)
  expect(getHeadlessPublicFetch()).toBe(replacement)
  registerHeadlessPublicFetch(null)
  expect(getHeadlessPublicFetch()).toBeNull()
})
