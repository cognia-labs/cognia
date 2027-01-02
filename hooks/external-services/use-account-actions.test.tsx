/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/hooks/plugins/use-external-service-runtime-profile", () => ({
  useExternalServiceRuntimeProfile: () => ({ local: "browser", gateway: "browser" }),
}))
jest.mock("@/hooks/use-connector-ingress", () => ({
  useConnectorIngress: () => ({ base: "https://relay.example" }),
}))
jest.mock("@/lib/db/plugins", () => ({ listPlugins: jest.fn() }))
jest.mock("@/lib/plugin/auth/connect", () => ({
  ...jest.requireActual<object>("@/lib/plugin/auth/connect"),
  connectProvider: jest.fn(async () => "host"),
}))
jest.mock("@/lib/plugin/auth/connection-manager", () => ({
  ...jest.requireActual<object>("@/lib/plugin/auth/connection-manager"),
  disconnect: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/auth/revoke-consumer-access", () => ({
  revokeConsumerAccess: jest.fn(async () => {}),
}))

import { listPlugins } from "@/lib/db/plugins"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { ConnectionView } from "@/lib/external-services/connection-view"
import { AuthConnectError, connectProvider } from "@/lib/plugin/auth/connect"
import {
  ConnectionIdentityConflict,
  disconnect,
  registerHostConnectionDriver,
} from "@/lib/plugin/auth/connection-manager"
import { revokeConsumerAccess } from "@/lib/plugin/auth/revoke-consumer-access"
import { useAccountActions } from "./use-account-actions"

const credentialContext = { localAuthorization: LOCAL_PERSON_RUN }
const account = (connection: object = {}) =>
  ({
    connection: {
      id: "host",
      providerId: "vendor",
      ownerPluginId: "owner",
      scopes: ["read"],
      ...connection,
    },
  }) as unknown as ConnectionView
const withProvider = (authProvider: object, manifest: object = {}) =>
  jest
    .mocked(listPlugins)
    .mockResolvedValue([
      { id: "owner", manifest: { authProviders: [authProvider], ...manifest } },
    ] as never)
const device = (cancel = jest.fn(async () => {})) => ({
  kind: "device-code" as const,
  userCode: "CODE",
  verificationUrl: "https://vendor.test/device",
  expiresAt: Date.now() + 60_000,
  intervalSeconds: 5,
  poll: jest.fn(async () => ({ status: "pending" as const })),
  cancel,
})
const withDriver = async (
  providerId: string,
  reauthorize: () => Promise<unknown>,
  check: () => Promise<void>
) => {
  const dispose = registerHostConnectionDriver(providerId, {
    publisher: "cognia",
    getCredentials: async () => ({ accessToken: "unused", scopes: [] }),
    disconnect: async () => {},
    reauthorize: reauthorize as never,
  })
  try {
    await check()
  } finally {
    dispose()
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(listPlugins).mockResolvedValue([])
})

it("does everything as the person at this page", async () => {
  const { result } = renderHook(() => useAccountActions())
  await act(async () => {
    expect(await result.current.connect("vendor")).toBe("host")
  })
  expect(connectProvider).toHaveBeenLastCalledWith({
    providerId: "vendor",
    scopes: [],
    credentialContext,
  })
  await act(() => result.current.reconnect(account()))
  expect(connectProvider).toHaveBeenLastCalledWith({
    providerId: "vendor",
    reconnect: "host",
    scopes: ["read"],
    credentialContext,
  })
  await act(() => result.current.disconnect(account()))
  expect(disconnect).toHaveBeenCalledWith("host", { revoke: true, credentialContext })
  await act(() => result.current.revokeConsumer(account(), "consumer"))
  expect(revokeConsumerAccess).toHaveBeenCalledWith("host", "consumer")
})

it("says what failed without the provider's own words, until the next action", async () => {
  const { result } = renderHook(() => useAccountActions())
  const fail = async (error: Error) => {
    jest.mocked(connectProvider).mockRejectedValueOnce(error)
    await act(async () => {
      expect(await result.current.connect("vendor")).toBeUndefined()
    })
    expect(result.current.busy).toBe(false)
    return result.current.failure
  }
  expect(await fail(new Error("private-provider-detail"))).toEqual({ kind: "failed" })
  expect(await fail(new ConnectionIdentityConflict())).toEqual({ kind: "identity-conflict" })
  expect(
    await fail(
      new AuthConnectError("UNAVAILABLE", "non-persistent-until-vault-unlock", {
        recovery: ["unlock-vault"],
      })
    )
  ).toMatchObject({
    kind: "failed",
    support: { reason: "non-persistent-until-vault-unlock", recovery: ["unlock-vault"] },
  })
  await act(async () => void (await result.current.connect("vendor")))
  expect(result.current.failure).toBeNull()
})

it("knows which sign-ins this device cannot do", async () => {
  withProvider({ id: "vendor", label: "Vendor", methods: ["client-credentials"] })
  const { result } = renderHook(() => useAccountActions())
  await waitFor(() =>
    expect(result.current.supportFor("vendor", "owner")).toMatchObject({
      availability: "blocked",
      reason: "confidential-exchange-unavailable",
    })
  )
  // Nothing is known about a provider no plugin declares.
  expect(result.current.supportFor("vendor", null)).toBeUndefined()
})

it("honors the restriction a manifest declares, even for a sign-in that could work", async () => {
  withProvider(
    { id: "vendor", label: "Vendor", methods: ["oauth-pkce"] },
    {
      runtimeCompatibility: {
        browser: { availability: "blocked", reason: "confidential-exchange-unavailable" },
      },
    }
  )
  const { result } = renderHook(() => useAccountActions())
  await waitFor(() =>
    expect(result.current.supportFor("vendor", "owner")?.availability).toBe("blocked")
  )
})

it("signs a Host account in again through its own driver", async () => {
  const reauthorize = jest.fn(async () => {})
  await withDriver("lark", reauthorize, async () => {
    const { result } = renderHook(() => useAccountActions())
    await act(() => result.current.reconnect(account({ providerId: "lark", ownerPluginId: null })))
    expect(reauthorize).toHaveBeenCalledWith("host", {
      ingressBase: "https://relay.example",
      credentialContext,
    })
    expect(connectProvider).not.toHaveBeenCalled()
    expect(result.current.authorization).toBeNull()
  })
})

it("hands over a code sign-in, and cancels one that nobody can see any more", async () => {
  const view = account({ providerId: "device-vendor", ownerPluginId: null })
  const shown = device()
  const late = device()
  const reauthorize = jest.fn().mockResolvedValueOnce(shown).mockResolvedValueOnce(late)
  await withDriver("device-vendor", reauthorize, async () => {
    const { result, unmount } = renderHook(() => useAccountActions())
    await act(() => result.current.reconnect(view))
    expect(result.current.authorization).toBe(shown)
    act(() => result.current.closeAuthorization())
    expect(result.current.authorization).toBeNull()

    const pending = result.current.reconnect(view)
    unmount()
    await pending
    expect(late.cancel).toHaveBeenCalledTimes(1)
    expect(shown.cancel).not.toHaveBeenCalled()
  })
})
