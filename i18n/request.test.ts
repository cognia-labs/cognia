import { defaultLocale } from "./config"
import { loadMessages } from "./messages"
import request from "./request"

jest.mock("next-intl/server", () => ({ getRequestConfig: (factory: unknown) => factory }))

it("renders the complete default catalog independently of the request locale", async () => {
  const config = await request({ requestLocale: Promise.resolve("zh-CN") })
  expect(config.locale).toBe(defaultLocale)
  expect(config.messages).toBe(await loadMessages(defaultLocale))
})
