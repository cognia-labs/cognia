const mockInvoke = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))

import {
  canListenForSignIn,
  listenForSignIn,
  parsePastedCallback,
  PASTED_CALLBACK_URL,
  stopListeningForSignIn,
  waitForSignIn,
} from "./device-callback"

it("listens on this device, not on the Host that is driven", async () => {
  expect(canListenForSignIn()).toBe(true)
  await listenForSignIn({ done: "yes", failed: "no" })
  expect(mockInvoke).toHaveBeenLastCalledWith("mcp_sign_in_listen", {
    page: { done: "yes", failed: "no" },
  })
  await waitForSignIn("one")
  expect(mockInvoke).toHaveBeenLastCalledWith("mcp_sign_in_wait", { listenerId: "one" })
  mockInvoke.mockRejectedValueOnce(new Error("gone"))
  await expect(stopListeningForSignIn("one")).resolves.toBeUndefined()
})

describe("the address that the person copies", () => {
  it("gives the code, also when the browser dropped the scheme", () => {
    const answer = { code: "a b", state: "s", iss: "https://id.test" }
    const query = "?code=a%20b&state=s&iss=https%3A%2F%2Fid.test&other=1"
    expect(parsePastedCallback(` ${PASTED_CALLBACK_URL}${query}\n`)).toEqual(answer)
    expect(parsePastedCallback(`127.0.0.1:41873/callback${query}`)).toEqual(answer)
    expect(parsePastedCallback(`${PASTED_CALLBACK_URL}?error=access_denied&state=s`)).toEqual({
      error: "access_denied",
      state: "s",
    })
  })

  it.each([
    "",
    "not an address",
    "https://id.test/authorize?code=c&state=s",
    "http://127.0.0.1:41873/other?code=c&state=s",
    "http://127.0.0.1:41873/callback?code=c",
    "http://127.0.0.1:41873/callback?state=s",
  ])("is refused when it is another one: %s", (text) => {
    expect(parsePastedCallback(text)).toBeNull()
  })
})
