/**
 * @jest-environment jsdom
 */
import React from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { OAuthLoginButton } from "./oauth-login-button"

// Mock next-intl
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

// Mock OAuth utilities
const mockBuildOAuthUrl = jest.fn()
const mockExchangeCodeForApiKey = jest.fn()
const mockGetOAuthState = jest.fn()
const mockParseOAuthCallback = jest.fn(() => null as Record<string, string | null> | null)
const mockClearOAuthState = jest.fn()
jest.mock("@cognia/provider-core/providers/oauth", () => ({
  buildOAuthUrl: (...args: unknown[]) => mockBuildOAuthUrl(...args),
  buildNativeOAuthRedirectUri: (id: string) => `cognia://provider/oauth/${id}`,
  parseNativeOAuthDeepLink: (raw: string) => {
    const m = /^cognia:\/\/provider\/oauth\/([^?#/]+)/.exec(raw)
    if (!m) return null
    const url = new URL(raw.replace(/^cognia:\/\//, "https://x/"))
    return { providerId: m[1], search: url.searchParams }
  },
  exchangeCodeForApiKey: (...args: unknown[]) => mockExchangeCodeForApiKey(...args),
  getOAuthState: () => mockGetOAuthState(),
  getOAuthCallbackQueryKeys: jest.fn(() => ["code", "error", "state"]),
  parseOAuthCallback: () => mockParseOAuthCallback(),
  verifyOAuthState: jest.fn(() => true),
  clearOAuthState: (state?: string) => mockClearOAuthState(state),
}))

// The account database the button sees as active. A login records it as the
// pending state's owner; the completion compares and pins its write to it.
let mockActiveDb = "cognia-acct-a"
jest.mock("@/lib/db/schema", () => {
  class DatabaseScopeChangedError extends Error {}
  return {
    DatabaseScopeChangedError,
    getDb: () => ({ name: mockActiveDb }),
    captureDatabaseScope: () => {
      const databaseName = mockActiveDb
      return {
        databaseName,
        databaseEpoch: 0,
        isActive: () => mockActiveDb === databaseName,
        assertActive: () => {
          if (mockActiveDb !== databaseName) throw new DatabaseScopeChangedError("scope changed")
        },
      }
    },
  }
})
const OWNED = {
  state: "attempt-a",
  providerId: "openrouter",
  codeVerifier: "ver",
  owner: "cognia-acct-a",
}
const SCOPE = expect.objectContaining({ assertActive: expect.any(Function) })

// Host detection + native plumbing
let mockIsTauri = false
let mockIsCapacitor = false
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsTauri }))
jest.mock("@/lib/platform/detect", () => ({ isCapacitor: () => mockIsCapacitor }))
const mockOpenUrl = jest.fn(async (_url: string) => undefined)
jest.mock("@/lib/native/opener", () => ({ openUrl: (url: string) => mockOpenUrl(url) }))
let deepLinkHandler: ((urls: string[]) => void) | null = null
jest.mock("@/lib/tauri/deep-link", () => ({
  getLaunchDeepLink: async () => null,
  onDeepLink: async (handler: (urls: string[]) => void) => {
    deepLinkHandler = handler
    return () => {
      deepLinkHandler = null
    }
  },
}))
jest.mock("@/lib/tauri/safe-unlisten", () => ({
  safeUnlisten: (fn: (() => void) | null) => fn?.(),
}))
let capacitorRouteHandler: ((route: { raw: string }) => void) | null = null
jest.mock("@/lib/capacitor/deeplink", () => ({
  getLaunchRoute: async () => null,
  subscribe: async (handler: (route: { raw: string }) => void) => {
    capacitorRouteHandler = handler
    return () => {
      capacitorRouteHandler = null
    }
  },
}))
const mockCloseCapacitorBrowser = jest.fn(async () => undefined)
jest.mock("@/lib/capacitor/browser", () => ({ close: () => mockCloseCapacitorBrowser() }))

// Mock stores
const mockUpdateProviderSettings = jest.fn()
const mockState: { providerSettings: Record<string, Record<string, unknown>> } = {
  providerSettings: {
    openrouter: { apiKey: "", oauthConnected: false },
    openrouterConnected: {
      apiKey: "test-key",
      oauthConnected: true,
      oauthExpiresAt: Date.now() + 86400000,
    },
    openrouterExpired: {
      apiKey: "test-key",
      oauthConnected: true,
      oauthExpiresAt: Date.now() - 86400000,
    },
    openrouterExpiringSoon: {
      apiKey: "test-key",
      oauthConnected: true,
      oauthExpiresAt: Date.now() + 3600000,
    },
  },
}

jest.mock("@/stores", () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) => {
    const state = {
      providerSettings: mockState.providerSettings,
      // The store works a patch function out from the stored row; so does this.
      updateProviderSettings: (id: string, patch: unknown, ...scope: unknown[]) =>
        mockUpdateProviderSettings(
          id,
          typeof patch === "function" ? patch(mockState.providerSettings[id]) : patch,
          ...scope
        ),
    }
    return selector(state)
  },
}))

// Mock providers
jest.mock("@cognia/provider-types", () => ({
  getAllProviders: () => ({
    openrouter: { defaultBaseURL: "https://openrouter.ai/api/v1" },
  }),
  PROVIDERS: {
    openrouter: {
      id: "openrouter",
      name: "OpenRouter",
      supportsOAuth: true,
    },
    openrouterConnected: {
      id: "openrouterConnected",
      name: "OpenRouter",
      supportsOAuth: true,
    },
    openrouterExpired: {
      id: "openrouterExpired",
      name: "OpenRouter",
      supportsOAuth: true,
    },
    openrouterExpiringSoon: {
      id: "openrouterExpiringSoon",
      name: "OpenRouter",
      supportsOAuth: true,
    },
    openai: {
      id: "openai",
      name: "OpenAI",
      supportsOAuth: false,
    },
  },
}))

// Mock cn utility
jest.mock("@/lib/utils", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}))

// Mock UI components
jest.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} data-testid="oauth-button">
      {children}
    </button>
  ),
}))

jest.mock("@/components/ui/tooltip")

describe("OAuthLoginButton", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockActiveDb = "cognia-acct-a"
    mockUpdateProviderSettings.mockResolvedValue(undefined)
  })

  it("renders for OAuth-supporting provider", () => {
    render(<OAuthLoginButton providerId="openrouter" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("does not render for non-OAuth provider", () => {
    render(<OAuthLoginButton providerId="openai" />)
    expect(screen.queryByTestId("oauth-button")).not.toBeInTheDocument()
  })

  it("displays login text", () => {
    render(<OAuthLoginButton providerId="openrouter" />)
    expect(screen.getByText("oauthLogin")).toBeInTheDocument()
  })

  it("handles login click", async () => {
    const { unmount } = render(<OAuthLoginButton providerId="openrouter" />)
    const button = screen.getByTestId("oauth-button")
    expect(button).toBeInTheDocument()
    // Unmount to prevent state updates after test ends
    unmount()
  })

  it("on the web, redirects with the route-based callback and finishes from the query string", async () => {
    mockIsTauri = false
    mockIsCapacitor = false
    mockBuildOAuthUrl.mockResolvedValue({ url: "https://openrouter.ai/auth?x=1", state: {} })
    const navigate = jest.fn()
    try {
      const { unmount } = render(<OAuthLoginButton providerId="openrouter" navigate={navigate} />)
      fireEvent.click(screen.getByTestId("oauth-button"))
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://openrouter.ai/auth?x=1"))
      // No native redirect URI on the web — the catalog's route-based default is used.
      expect(mockBuildOAuthUrl).toHaveBeenCalledWith("openrouter", {
        redirectUri: undefined,
        owner: "cognia-acct-a",
      })
      unmount()

      // Callback landing: `?oauthProvider=openrouter&code=abc` → exchange → save key.
      window.history.pushState(
        {},
        "",
        "/settings?section=providers&oauthProvider=openrouter&code=abc"
      )
      mockParseOAuthCallback.mockReturnValue({ code: "abc", error: null, state: null })
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-or-new" })
      render(<OAuthLoginButton providerId="openrouter" />)
      await waitFor(() =>
        expect(mockUpdateProviderSettings).toHaveBeenCalledWith(
          "openrouter",
          expect.objectContaining({ apiKey: "sk-or-new", oauthConnected: true, enabled: true }),
          SCOPE
        )
      )
      expect(mockExchangeCodeForApiKey).toHaveBeenCalledWith("openrouter", {
        code: "abc",
        codeVerifier: "ver",
      })
      // The one-shot callback params are scrubbed from the address bar.
      expect(window.location.search).not.toContain("code=")
      expect(window.location.search).not.toContain("oauthProvider=")
    } finally {
      window.history.pushState({}, "", "/")
      mockParseOAuthCallback.mockReturnValue(null)
    }
  })

  it("ignores a web callback addressed to a different provider", async () => {
    window.history.pushState({}, "", "/settings?oauthProvider=someone-else&code=abc")
    try {
      mockParseOAuthCallback.mockReturnValue({ code: "abc", error: null, state: null })
      render(<OAuthLoginButton providerId="openrouter" />)
      await new Promise((r) => setTimeout(r, 0))
      expect(mockExchangeCodeForApiKey).not.toHaveBeenCalled()
    } finally {
      window.history.pushState({}, "", "/")
      mockParseOAuthCallback.mockReturnValue(null)
    }
  })

  it("on the desktop, opens the system browser with the cognia:// redirect and finishes from the deep link", async () => {
    mockIsTauri = true
    try {
      mockBuildOAuthUrl.mockResolvedValue({ url: "https://openrouter.ai/auth?native=1", state: {} })
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-or-native" })
      render(<OAuthLoginButton providerId="openrouter" />)
      await waitFor(() => expect(deepLinkHandler).not.toBeNull())
      fireEvent.click(screen.getByTestId("oauth-button"))
      await waitFor(() =>
        expect(mockOpenUrl).toHaveBeenCalledWith("https://openrouter.ai/auth?native=1")
      )
      expect(mockBuildOAuthUrl).toHaveBeenCalledWith("openrouter", {
        redirectUri: "cognia://provider/oauth/openrouter",
        owner: "cognia-acct-a",
      })
      // The IdP redirects to the deep link; the plugin hands it to the renderer.
      deepLinkHandler?.(["cognia://provider/oauth/openrouter?code=native-code"])
      await waitFor(() =>
        expect(mockUpdateProviderSettings).toHaveBeenCalledWith(
          "openrouter",
          expect.objectContaining({ apiKey: "sk-or-native", oauthConnected: true }),
          SCOPE
        )
      )
      // A deep link for another provider is ignored by this button.
      mockUpdateProviderSettings.mockClear()
      deepLinkHandler?.(["cognia://provider/oauth/other?code=x"])
      await new Promise((r) => setTimeout(r, 0))
      expect(mockUpdateProviderSettings).not.toHaveBeenCalled()
    } finally {
      mockIsTauri = false
    }
  })

  it("on the mobile shell, opens the in-app browser and finishes from the appUrlOpen deep link", async () => {
    mockIsCapacitor = true
    try {
      mockBuildOAuthUrl.mockResolvedValue({ url: "https://openrouter.ai/auth?m=1", state: {} })
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-or-mobile" })
      render(<OAuthLoginButton providerId="openrouter" />)
      await waitFor(() => expect(capacitorRouteHandler).not.toBeNull())
      fireEvent.click(screen.getByTestId("oauth-button"))
      await waitFor(() =>
        expect(mockOpenUrl).toHaveBeenCalledWith("https://openrouter.ai/auth?m=1")
      )
      capacitorRouteHandler?.({ raw: "cognia://provider/oauth/openrouter?code=m-code" })
      await waitFor(() =>
        expect(mockUpdateProviderSettings).toHaveBeenCalledWith(
          "openrouter",
          expect.objectContaining({ apiKey: "sk-or-mobile" }),
          SCOPE
        )
      )
      // The in-app browser sheet is dismissed so the result is visible.
      expect(mockCloseCapacitorBrowser).toHaveBeenCalled()
      // An IdP error surfaces instead of an exchange.
      mockExchangeCodeForApiKey.mockClear()
      capacitorRouteHandler?.({ raw: "cognia://provider/oauth/openrouter?error=access_denied" })
      await waitFor(() => expect(screen.getByText("access_denied")).toBeInTheDocument())
      expect(mockExchangeCodeForApiKey).not.toHaveBeenCalled()
    } finally {
      mockIsCapacitor = false
    }
  })

  describe("account binding (F12)", () => {
    beforeEach(() => {
      mockIsCapacitor = true
      mockBuildOAuthUrl.mockResolvedValue({ url: "https://openrouter.ai/auth?m=1", state: {} })
    })
    afterEach(() => {
      mockIsCapacitor = false
    })

    async function deliver(raw: string) {
      render(<OAuthLoginButton providerId="openrouter" />)
      await waitFor(() => expect(capacitorRouteHandler).not.toBeNull())
      capacitorRouteHandler?.({ raw })
    }

    it("refuses a callback whose login was started in another account and drops its state", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      mockActiveDb = "cognia-acct-b"
      await deliver("cognia://provider/oauth/openrouter?code=from-a")
      await waitFor(() => expect(screen.getByText("oauthAccountChanged")).toBeInTheDocument())
      expect(mockExchangeCodeForApiKey).not.toHaveBeenCalled()
      expect(mockUpdateProviderSettings).not.toHaveBeenCalled()
      expect(mockClearOAuthState).toHaveBeenCalled()
    })

    it("refuses a pending state that names no owner", async () => {
      mockGetOAuthState.mockReturnValue({ providerId: "openrouter", codeVerifier: "ver" })
      await deliver("cognia://provider/oauth/openrouter?code=ownerless")
      await waitFor(() => expect(screen.getByText("oauthAccountChanged")).toBeInTheDocument())
      expect(mockExchangeCodeForApiKey).not.toHaveBeenCalled()
    })

    it("does not save a superseded exchange or clear the next login", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockImplementationOnce(async () => {
        mockGetOAuthState.mockReturnValue({ ...OWNED, state: "attempt-b" })
        return { apiKey: "previous" }
      })
      await deliver("cognia://provider/oauth/openrouter?code=slow")
      await waitFor(() => expect(mockExchangeCodeForApiKey).toHaveBeenCalled())
      expect(mockUpdateProviderSettings).not.toHaveBeenCalled()
      expect(mockClearOAuthState).not.toHaveBeenCalled()
    })

    it("ignores a late error from a different attempt", async () => {
      mockGetOAuthState.mockReturnValue({ ...OWNED, state: "attempt-b" })
      await deliver("cognia://provider/oauth/openrouter?error=cancelled&state=attempt-a")
      expect(mockClearOAuthState).not.toHaveBeenCalled()
      expect(screen.queryByText("cancelled")).not.toBeInTheDocument()
    })

    it("discards the credential when the account switches during the exchange", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      let finish!: (value: { apiKey: string }) => void
      mockExchangeCodeForApiKey.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      await deliver("cognia://provider/oauth/openrouter?code=slow")
      await waitFor(() => expect(mockExchangeCodeForApiKey).toHaveBeenCalled())
      mockActiveDb = "cognia-acct-b"
      finish({ apiKey: "sk-for-a" })
      await waitFor(() => expect(screen.getByText("oauthAccountChanged")).toBeInTheDocument())
      expect(mockUpdateProviderSettings).not.toHaveBeenCalled()
      expect(mockClearOAuthState).toHaveBeenCalled()
    })

    it("pins the write to the starting account: a switch during the save surfaces instead of landing elsewhere", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-for-a" })
      mockUpdateProviderSettings.mockImplementation(
        async (_id: string, _patch: unknown, scope: { assertActive(): void }) => {
          mockActiveDb = "cognia-acct-b"
          scope.assertActive()
        }
      )
      await deliver("cognia://provider/oauth/openrouter?code=mid-save")
      await waitFor(() => expect(screen.getByText("oauthAccountChanged")).toBeInTheDocument())
    })

    it.each([
      [
        "another server",
        "https://relay.test/v1",
        { baseURL: "", customHeaders: undefined, apiKeys: undefined },
      ],
      ["OpenRouter's own", "https://openrouter.ai/api/v1", {}],
    ])("saves the vendor's key over a row that was on %s", async (_name, baseURL, reset) => {
      const before = mockState.providerSettings.openrouter
      mockState.providerSettings.openrouter = {
        apiKey: "FAKE-OLD",
        apiKeys: ["FAKE-OLD"],
        baseURL,
        customHeaders: { "X-Relay": "FAKE-TOKEN" },
      }
      try {
        mockGetOAuthState.mockReturnValue(OWNED)
        mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "FAKE-ISSUED" })
        await deliver("cognia://provider/oauth/openrouter?code=reset")
        await waitFor(() => expect(mockUpdateProviderSettings).toHaveBeenCalled())
        const patch = mockUpdateProviderSettings.mock.calls[0][1]
        expect(patch).toMatchObject({ apiKey: "FAKE-ISSUED", oauthConnected: true, ...reset })
        // Nothing of the row is touched when it already was at the vendor.
        expect("customHeaders" in patch).toBe("customHeaders" in reset)
        expect("baseURL" in patch).toBe("baseURL" in reset)
      } finally {
        mockState.providerSettings.openrouter = before
      }
    })

    it("keeps the pending state and shows the failure when the credential cannot be saved", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-for-a" })
      mockUpdateProviderSettings.mockRejectedValue(new Error("disk full"))
      await deliver("cognia://provider/oauth/openrouter?code=save-fails")
      await waitFor(() => expect(screen.getByText("oauthSaveFailed")).toBeInTheDocument())
      expect(mockClearOAuthState).not.toHaveBeenCalled()
    })

    it("consumes the pending state only after the save has resolved", async () => {
      mockGetOAuthState.mockReturnValue(OWNED)
      mockExchangeCodeForApiKey.mockResolvedValue({ apiKey: "sk-for-a" })
      let saved!: () => void
      mockUpdateProviderSettings.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            saved = resolve
          })
      )
      await deliver("cognia://provider/oauth/openrouter?code=ordered")
      await waitFor(() => expect(mockUpdateProviderSettings).toHaveBeenCalled())
      expect(mockClearOAuthState).not.toHaveBeenCalled()
      saved()
      await waitFor(() => expect(mockClearOAuthState).toHaveBeenCalledWith(OWNED.state))
    })
  })

  it("does not render for unknown provider", () => {
    render(<OAuthLoginButton providerId="unknown" />)
    expect(screen.queryByTestId("oauth-button")).not.toBeInTheDocument()
  })

  it("renders with default variant", () => {
    render(<OAuthLoginButton providerId="openrouter" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("renders with custom size", () => {
    render(<OAuthLoginButton providerId="openrouter" size="lg" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("renders with custom className", () => {
    render(<OAuthLoginButton providerId="openrouter" className="custom-class" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("shows connected state for OAuth-connected provider", () => {
    render(<OAuthLoginButton providerId="openrouterConnected" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("shows expired state for expired OAuth token", () => {
    render(<OAuthLoginButton providerId="openrouterExpired" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })

  it("shows warning state for soon-to-expire OAuth token", () => {
    render(<OAuthLoginButton providerId="openrouterExpiringSoon" />)
    expect(screen.getByTestId("oauth-button")).toBeInTheDocument()
  })
})
