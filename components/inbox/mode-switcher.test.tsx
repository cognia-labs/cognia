/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { error: jest.fn(), info: jest.fn() } }))

// ---------------------------------------------------------------------------
// Mocks. All factory functions, no variables referenced before declaration.
// ---------------------------------------------------------------------------

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn().mockReturnValue(false),
}))

const mockMutate = jest.fn().mockResolvedValue({ route: "local", conversationKey: "ck" })
// ADR-0131: override writes go through the shell-agnostic facade, which
// picks local-host vs. relay-to-paired-host. The control just describes
// its edit as one mutation.
jest.mock("@/lib/connectors/inbox-writes", () => ({
  mutateConversationOverride: (...a: unknown[]) => mockMutate(...a),
}))

jest.mock("@/components/ui/dropdown-menu")

// ---------------------------------------------------------------------------
// Subject + imported mocks (after mocks are registered)
// ---------------------------------------------------------------------------

import { ModeSwitcher } from "./mode-switcher"
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"

const mockInvoke = invoke as jest.Mock
const mockIsTauri = isTauri as jest.Mock
const mockUpsert = mockMutate

describe("ModeSwitcher", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUpsert.mockReset().mockResolvedValue({ route: "local", conversationKey: "ck1" })
    mockInvoke.mockReset().mockResolvedValue(undefined)
    mockIsTauri.mockReturnValue(false)
  })

  it("renders the current preset label", () => {
    render(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="assistant"
        targetKind="direct"
        sourceHint="Inherited from the character"
      />
    )
    // "Assistant" appears in both the trigger badge and the dropdown options.
    expect(screen.getAllByText("Assistant").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/managed separately from chat presets/i)).toBeInTheDocument()
    expect(screen.getByText("Inherited from the character")).toBeInTheDocument()
    expect(screen.getByTestId("mode-switcher-trigger")).toHaveAttribute(
      "data-selection",
      "assistant"
    )
  })

  // The whole point of the rewrite: a preset write must carry the AXES, not
  // just the legacy mirror. `objectContaining({ mode })` passed even while the
  // chip was clearing `autonomy` / `engagement` and stranding a delegated
  // conversation, so this asserts the complete mutation.
  it("writes the preset's axes, the legacy mirror and the assignment clear", async () => {
    const onSelectionChange = jest.fn()
    render(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="draft"
        targetKind="team"
        onSelectionChange={onSelectionChange}
      />
    )

    fireEvent.click(screen.getByTestId("mode-option-delegate"))

    await waitFor(() => {
      expect(mockUpsert).toHaveBeenCalledWith({
        kind: "upsert",
        input: {
          conversationKey: "ck1",
          sessionId: "s1",
          autonomy: "act",
          engagement: "background",
          mode: "auto",
          routingSource: undefined,
          assignmentPreviousMode: undefined,
          assignmentPreviousAutonomy: undefined,
          assignmentPreviousEngagement: undefined,
          assignmentPreviousRouting: undefined,
          modeForcedBy: undefined,
        },
      })
    })
    expect(onSelectionChange).toHaveBeenCalledWith("delegate")
  })

  // Switching back off `delegate` after unbinding a target has to CLEAR the
  // frozen background value, or the conversation keeps running in the
  // background under a preset that says it answers inline. `undefined` here is
  // an explicit clear, and the relay encodes it (see `encodeOverrideMutationClears`).
  it("marks a remote change as queued for the Host", async () => {
    mockUpsert.mockResolvedValueOnce({ route: "remote", conversationKey: "ck1" })
    render(
      <ModeSwitcher conversationKey="ck1" sessionId="s1" selection="draft" targetKind="team" />
    )
    fireEvent.click(screen.getByTestId("mode-option-delegate"))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/queued/i)))
  })
  it("clears a frozen engagement when leaving delegate", async () => {
    render(
      <ModeSwitcher conversationKey="ck1" sessionId="s1" selection="delegate" targetKind="direct" />
    )

    fireEvent.click(screen.getByTestId("mode-option-assistant"))

    await waitFor(() => {
      const input = mockUpsert.mock.calls[0][0].input as Record<string, unknown>
      expect("engagement" in input).toBe(true)
      expect(input.engagement).toBeUndefined()
      expect(input.autonomy).toBe("act")
    })
  })

  it("disables assistant when a team or workflow is bound and tailors draft copy by target (F4, F5)", async () => {
    const { rerender } = render(
      <ModeSwitcher conversationKey="ck1" sessionId="s1" selection="delegate" targetKind="team" />
    )

    const assistantOption = screen.getByTestId("mode-option-assistant")
    expect(assistantOption).toBeDisabled()
    expect(
      screen.getByText(
        "Bound Squad or workflow runs in background as Delegate; unbind it first to answer inline."
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText("Generates a Squad plan and waits for confirmation before running.")
    ).toBeInTheDocument()

    fireEvent.click(assistantOption)
    await waitFor(() => expect(mockUpsert).not.toHaveBeenCalled())

    rerender(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="delegate"
        targetKind="workflow"
      />
    )
    expect(
      screen.getByText("Asks for confirmation before starting the bound workflow.")
    ).toBeInTheDocument()
  })

  it("writes observe + human for silent", async () => {
    render(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="assistant"
        targetKind="direct"
      />
    )

    fireEvent.click(screen.getByTestId("mode-option-silent"))

    await waitFor(() => {
      const input = mockUpsert.mock.calls[0][0].input as Record<string, unknown>
      expect(input.autonomy).toBe("observe")
      expect(input.engagement).toBe("human")
      expect(input.mode).toBe("manual")
    })
  })

  it("allows delegate on a direct-target single-agent conversation (F5)", async () => {
    render(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="assistant"
        targetKind="direct"
      />
    )

    const option = screen.getByTestId("mode-option-delegate")
    expect(option).not.toBeDisabled()

    fireEvent.click(option)
    await waitFor(() => {
      expect(mockUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "upsert",
          input: expect.objectContaining({
            autonomy: "act",
            engagement: "background",
            mode: "auto",
          }),
        })
      )
    })
  })

  // `custom` is a read-out of axes no preset names, so it opens the advanced
  // editor instead of inventing a second axis editor in the chip.
  it("offers custom only when the stored axes already are custom", () => {
    const { rerender } = render(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="assistant"
        targetKind="direct"
      />
    )
    expect(screen.queryByTestId("mode-option-custom")).toBeNull()

    const onOpenAdvanced = jest.fn()
    rerender(
      <ModeSwitcher
        conversationKey="ck1"
        sessionId="s1"
        selection="custom"
        targetKind="direct"
        onOpenAdvanced={onOpenAdvanced}
      />
    )
    fireEvent.click(screen.getByTestId("mode-option-custom"))
    expect(onOpenAdvanced).toHaveBeenCalled()
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each(["draft", "silent", "delegate"] as const)(
    "leaves %s interruption to the conversation owner on desktop",
    async (preset) => {
      mockIsTauri.mockReturnValue(true)

      render(
        <ModeSwitcher
          conversationKey="ck2"
          sessionId="s2"
          selection="assistant"
          targetKind="team"
        />
      )

      fireEvent.click(screen.getByTestId(`mode-option-${preset}`))

      await waitFor(() => {
        expect(mockUpsert).toHaveBeenCalledTimes(1)
      })
      expect(mockInvoke).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    "reports a rejected override write and allows retry (desktop %s)",
    async (desktop) => {
      mockIsTauri.mockReturnValue(desktop)
      mockMutate.mockRejectedValueOnce(new Error("offline"))
      const onSelectionChange = jest.fn()
      render(
        <ModeSwitcher
          conversationKey="ck"
          sessionId="s"
          selection="assistant"
          targetKind="direct"
          onSelectionChange={onSelectionChange}
        />
      )
      fireEvent.click(screen.getByTestId("mode-option-silent"))
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
      expect(onSelectionChange).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(screen.getByTestId("mode-switcher-trigger")).toBeEnabled()
      fireEvent.click(screen.getByTestId("mode-option-silent"))
      await waitFor(() => expect(onSelectionChange).toHaveBeenCalledWith("silent"))
    }
  )

  it("still writes the override off the desktop, without the interrupt", async () => {
    mockIsTauri.mockReturnValue(false)

    render(
      <ModeSwitcher
        conversationKey="ck3"
        sessionId="s3"
        selection="assistant"
        targetKind="direct"
      />
    )

    fireEvent.click(screen.getByTestId("mode-option-silent"))

    await waitFor(() => {
      expect(mockUpsert).toHaveBeenCalled()
    })
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})
