import { useRefusedSignInStore } from "./refused-sign-in-store"

const { refuse, forget } = useRefusedSignInStore.getState()
const refused = () => useRefusedSignInStore.getState().refused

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

it("changes nothing for a provider it does not know, so no reader renders again", () => {
  const before = useRefusedSignInStore.getState()
  forget("codex")
  forget()
  expect(useRefusedSignInStore.getState()).toBe(before)
})
