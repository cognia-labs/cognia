import { useRefusedSignInStore } from "./refused-sign-in-store"

const { refuse, forget } = useRefusedSignInStore.getState()
const refused = () =>
  Object.fromEntries(
    Object.entries(useRefusedSignInStore.getState().refused).map(([id, { credential }]) => [
      id,
      credential,
    ])
  )

afterEach(() => forget())

it("keeps one refusal for each provider and forgets them one by one or together", () => {
  refuse("codex", "sign-in")
  refuse("anthropic", "relay-key")
  expect(refused()).toEqual({ codex: "sign-in", anthropic: "relay-key" })
  forget("codex")
  expect(refused()).toEqual({ anthropic: "relay-key" })
  forget()
  expect(refused()).toEqual({})
})

it("knows when a provider refused last", () => {
  const now = jest.spyOn(Date, "now").mockReturnValue(1)
  refuse("codex", "sign-in")
  now.mockReturnValue(2)
  refuse("codex", "sign-in")
  expect(useRefusedSignInStore.getState().refused.codex.at).toBe(2)
  now.mockRestore()
})

it("changes nothing for a provider it does not know, so no reader renders again", () => {
  const before = useRefusedSignInStore.getState()
  forget("codex")
  forget()
  expect(useRefusedSignInStore.getState()).toBe(before)
})
