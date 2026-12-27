import {
  __resetProviderSignInsForTesting,
  ensureProviderSignIns,
  getProviderAvailability,
  getProviderSignIns,
  subscribeProviderSignIns,
} from "./provider-availability"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import { isTauri } from "@/lib/platform/detect"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { listSubscriptionProviders } from "@/lib/subscription/core/provider-registry"
import { notifySubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { getActiveAccount } from "@/lib/subscription/core/transport"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import type { AppSettings } from "@cognia/agent-config-types"

jest.mock("@/lib/ai/providers/sidecar-credentials", () => ({
  hasApiKey: jest.fn(),
  hasOauthBearer: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(),
}))
jest.mock("@/lib/runtime/standalone-mode", () => ({ isStandaloneChatMode: jest.fn() }))
jest.mock("@/lib/subscription/core/transport", () => ({ getActiveAccount: jest.fn() }))

const account = jest.mocked(getActiveAccount)
const signedInTo = (...ids: string[]) =>
  account.mockImplementation(
    async (id) => ({ activeAccountId: ids.includes(id) ? `${id}-1` : null }) as never
  )
const QUESTIONS = listSubscriptionProviders().length

beforeEach(() => {
  __resetProviderSignInsForTesting()
  jest.clearAllMocks()
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(isStandaloneChatMode).mockReturnValue(false)
  jest.mocked(hasApiKey).mockResolvedValue(false)
  jest.mocked(hasOauthBearer).mockResolvedValue(false)
  signedInTo()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("provider sign-ins", () => {
  it("asks once however many readers there are, and tells them once", async () => {
    signedInTo("codex")
    const listener = jest.fn()
    subscribeProviderSignIns(listener)
    subscribeProviderSignIns(jest.fn())
    await Promise.all([ensureProviderSignIns([]), ensureProviderSignIns([])])
    await ensureProviderSignIns([])

    expect(account).toHaveBeenCalledTimes(QUESTIONS)
    expect(hasApiKey).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getProviderSignIns()).toMatchObject({ accounts: { codex: true }, anthropicHost: false })
  })

  it("asks each question once more when a sign-in changes", async () => {
    await Promise.all([ensureProviderSignIns([]), ensureProviderSignIns([])])
    account.mockClear()
    signedInTo("anthropic")
    notifySubscriptionChanged()
    await settle()

    expect(account).toHaveBeenCalledTimes(QUESTIONS)
    expect(getProviderSignIns().accounts.anthropic).toBe(true)
  })

  it("gives the changed provider's refused sign-in another try, and no other's", async () => {
    await ensureProviderSignIns([])
    const { refuse } = useRefusedSignInStore.getState()
    refuse("codex", "sign-in")
    refuse("anthropic", "sign-in")
    notifySubscriptionChanged("codex")
    expect(Object.keys(useRefusedSignInStore.getState().refused)).toEqual(["anthropic"])
    // Nobody knows which one changed, so all of them get one.
    notifySubscriptionChanged()
    expect(useRefusedSignInStore.getState().refused).toEqual({})
    await settle()
  })

  it("keeps a failed query unanswered and asks it again", async () => {
    account.mockRejectedValue(new Error("vault locked"))
    jest.mocked(hasApiKey).mockRejectedValue(new Error("no sidecar"))
    const settings = {
      providerSettings: { anthropic: { enabled: true } },
    } as unknown as AppSettings
    await ensureProviderSignIns([])
    expect(getProviderAvailability("anthropic", settings).status).toBe("unknown")

    signedInTo("anthropic")
    await ensureProviderSignIns([])
    expect(getProviderAvailability("anthropic", settings).status).toBe("ready")
  })

  it("drops an answer that a sign-in change overtook", async () => {
    let answerOld = (_: unknown) => {}
    account.mockImplementation(() => new Promise((resolve) => (answerOld = resolve as never)))
    const first = ensureProviderSignIns([])
    signedInTo()
    notifySubscriptionChanged()
    answerOld({ activeAccountId: "old" })
    await settle()
    for (const signedIn of Object.values(getProviderSignIns().accounts))
      expect(signedIn).toBe(false)
    void first
  })

  it("asks only about a provider that was added", async () => {
    await ensureProviderSignIns([])
    account.mockClear()
    const added = {
      id: "relay",
      isCustom: true,
      customName: "Relay",
      customModels: [],
      apiProtocol: "openai",
      enabled: true,
      subscription: {},
    } as never
    const ids = listSubscriptionProviders([added]).map(({ id }) => id)
    await ensureProviderSignIns([added])
    expect(account.mock.calls.map(([id]) => id)).toEqual(ids.includes("relay") ? ["relay"] : [])
  })

  it("has nothing to ask on a device of its own, and no answer on a paired one", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    jest.mocked(isStandaloneChatMode).mockReturnValue(true)
    const settings = {
      providerSettings: { anthropic: { enabled: true } },
    } as unknown as AppSettings
    await ensureProviderSignIns([])
    expect(getProviderAvailability("anthropic", settings).status).toBe("needs_setup")

    jest.mocked(isStandaloneChatMode).mockReturnValue(false)
    expect(getProviderAvailability("anthropic", settings).status).toBe("unknown")
    expect(account).not.toHaveBeenCalled()
  })
})
