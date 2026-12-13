/**
 * @jest-environment jsdom
 *
 * `session_history_search` (F6 / F16). `dispatchCommand` hands the payload to
 * the paired-session read surface (`desktop-message-source.ts`), which holds
 * shared conversations to the shared-session read check; the dispatcher loads
 * neither the search nor the check itself.
 */

import "fake-indexeddb/auto"

jest.mock("@/lib/companion/desktop-message-source", () => ({
  searchSessionHistory: jest.fn(async () => ({ hits: [] })),
}))

import { dispatchCommand } from "./desktop-write-source"

const messageSource = jest.requireMock("@/lib/companion/desktop-message-source") as {
  searchSessionHistory: jest.Mock
}

beforeEach(() => jest.clearAllMocks())

describe("dispatchCommand: session_history_search", () => {
  it("hands the payload to the paired-session history search", async () => {
    const payload = { query: "pnpm", pairedReader: "owner", callerDeviceId: "dev-A" }
    await expect(dispatchCommand("session_history_search", payload)).resolves.toEqual({
      hits: [],
    })
    expect(messageSource.searchSessionHistory).toHaveBeenCalledTimes(1)
    expect(messageSource.searchSessionHistory).toHaveBeenCalledWith(payload)
  })
})
