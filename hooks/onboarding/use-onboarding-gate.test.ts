/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { AppSettings } from "@cognia/agent-config-types"
import { createOnboardingRequest, failOnboardingRequest } from "@/lib/onboarding/request"

const countSessions = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ countSessions: () => countSessions() }))

const detectPlatform = jest.fn(() => "tauri")
jest.mock("@/lib/platform/detect", () => ({ detectPlatform: () => detectPlatform() }))

let storeState: { loaded: boolean; settings: AppSettings | null } = {
  loaded: false,
  settings: null,
}
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: Object.assign(
    (selector: (s: typeof storeState) => unknown) => selector(storeState),
    { getState: () => storeState }
  ),
}))

import { useOnboardingGate } from "./use-onboarding-gate"

const settingsOf = (patch: Partial<AppSettings> = {}): AppSettings =>
  ({ id: "singleton", ...patch }) as AppSettings

beforeEach(() => {
  window.localStorage.clear()
  countSessions.mockReset().mockResolvedValue(0)
  detectPlatform.mockReturnValue("tauri")
  storeState = { loaded: false, settings: null }
})

describe("useOnboardingGate", () => {
  it("stays resolving until settings hydrate", async () => {
    const { result } = renderHook(() => useOnboardingGate())
    expect(result.current.status).toBe("resolving")
    // Acting now would make a long-time user look like a fresh install.
    expect(countSessions).not.toHaveBeenCalled()
  })

  it("enters the flow on a fresh install", async () => {
    storeState = { loaded: true, settings: settingsOf() }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("enter"))
  })

  it("skips for a long-time user who has chats but no progress record", async () => {
    countSessions.mockResolvedValue(4)
    storeState = { loaded: true, settings: settingsOf() }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("skip"))
  })

  it("skips once onboarding is recorded complete", async () => {
    storeState = {
      loaded: true,
      settings: settingsOf({
        onboardingProgress: { version: 1, path: "completed", completedAt: "2026-08-01T00:00:00Z" },
      }),
    }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("skip"))
  })

  it("releases a latched enter verdict the moment the flow records a skip", async () => {
    storeState = { loaded: true, settings: settingsOf() }
    const { result, rerender } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("enter"))

    // The flow's Skip writes `skippedAt` and then navigates home. The boot
    // verdict is latched, so without a live settlement read the gate would
    // still say "enter" and bounce the user straight back into the flow.
    storeState = {
      loaded: true,
      settings: settingsOf({
        onboardingProgress: {
          version: 1,
          path: "provider_skipped",
          lastStep: "provider",
          skippedAt: "2026-08-16T00:00:00.000Z",
        },
      }),
    }
    rerender()
    expect(result.current.status).toBe("skip")
    // Still a one-shot count: settlement is read from settings, not re-probed.
    expect(countSessions).toHaveBeenCalledTimes(1)
  })

  it("releases a latched enter verdict once the first run completes", async () => {
    storeState = { loaded: true, settings: settingsOf() }
    const { result, rerender } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("enter"))
    storeState = {
      loaded: true,
      settings: settingsOf({
        onboardingProgress: {
          version: 1,
          path: "completed",
          completedAt: "2026-08-16T00:00:00.000Z",
        },
      }),
    }
    rerender()
    expect(result.current.status).toBe("skip")
  })

  it("releases a latched enter verdict as soon as a starter card queues an active handoff (C01)", async () => {
    storeState = { loaded: true, settings: settingsOf() }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("enter"))

    // Picking a starter card creates an awaiting-input request BEFORE onboardingProgress
    // settles; the gate must release so ChatView can mount and send the first prompt.
    act(() => {
      createOnboardingRequest({
        cardId: "summarize-web",
        sessionId: "s1",
        skillId: "skill_builtin_cognia_onboarding",
        prompt: "Summarize a web page.",
      })
    })
    expect(result.current.status).toBe("skip")

    // Once the handoff releases `"enter"` → `"skip"`, transitioning the request
    // to a terminal state (`failed` or `succeeded`) MUST keep `"skip"` one-way
    // so `OnboardingGate` never bounces `ChatView` back to `/onboarding` during
    // the async `completeOnboarding` / `skipOnboarding` write window (C01).
    act(() => {
      failOnboardingRequest("s1", "model unavailable")
    })
    expect(result.current.status).toBe("skip")
  })

  it("does not let a settled record pre-empt the resolving state", () => {
    // Hydrated but not yet counted: the verdict must still come from the
    // effect, so the session count gets to run.
    storeState = {
      loaded: true,
      settings: settingsOf({
        onboardingProgress: { version: 1, path: "completed", completedAt: "2026-08-01T00:00:00Z" },
      }),
    }
    const { result } = renderHook(() => useOnboardingGate())
    expect(result.current.status).toBe("resolving")
  })

  it("treats a failed session count as an existing install rather than trapping the user", async () => {
    countSessions.mockRejectedValue(new Error("dexie down"))
    storeState = { loaded: true, settings: settingsOf() }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.status).toBe("skip"))
  })

  it("resolves the shell from the platform and the mobile runtime mode", async () => {
    detectPlatform.mockReturnValue("mobile")
    storeState = { loaded: true, settings: settingsOf({ mobileRuntimeMode: "paired" }) }
    const { result } = renderHook(() => useOnboardingGate())
    await waitFor(() => expect(result.current.shell).toBe("mobile-paired"))
  })
})
