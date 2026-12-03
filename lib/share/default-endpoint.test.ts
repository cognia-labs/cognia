import { DEFAULT_SHARE_URL, defaultShareBaseUrl, normalizeShareBaseUrl } from "./default-endpoint"

it("is the build-time endpoint without its trailing slash", () => {
  expect(defaultShareBaseUrl()).toBe(DEFAULT_SHARE_URL.replace(/\/+$/, ""))
  expect(normalizeShareBaseUrl("https://share.example//")).toBe("https://share.example")
})

it("loads neither the settings row nor the keyring", () => {
  // The public viewer calls this with no account open, where a settings or
  // keyring read would open (and create) the legacy app database; importing
  // either module also puts the database code on the public page.
  const loaded: string[] = []
  jest.isolateModules(() => {
    jest.doMock("@/lib/db/settings", () => {
      loaded.push("settings")
      return {}
    })
    jest.doMock("@/lib/keyring", () => {
      loaded.push("keyring")
      return {}
    })
    jest.requireActual("./default-endpoint")
  })
  // doMock outlives isolateModules; later tests need the real modules.
  jest.dontMock("@/lib/db/settings")
  jest.dontMock("@/lib/keyring")
  expect(loaded).toEqual([])
})
