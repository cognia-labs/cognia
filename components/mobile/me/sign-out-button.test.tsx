/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { DEFAULT_BIOMETRIC_GUARD } from "@cognia/agent-config-types"
import type { VerifyOutcome } from "@/lib/capacitor/biometric"

// The real button drives the real hook. Only the seams below it are faked: the
// credential book, the removal, the biometric prompt and navigation. Each one
// can be held open with a deferred promise to act during the gap.

const routerMock = { replace: jest.fn() }
jest.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}))

const verifyMock = jest.fn(async (_opts: unknown): Promise<VerifyOutcome> => ({ kind: "verified" }))
jest.mock("@/lib/capacitor/biometric", () => ({
  verify: (opts: unknown) => verifyMock(opts),
}))

const removeMock: jest.Mock<Promise<void>, [unknown]> = jest.fn(
  async (_input: unknown) => undefined
)
jest.mock("@/lib/companion/host-removal", () => ({
  removeCompanionHost: (input: unknown) => removeMock(input),
}))

interface FakeHost {
  hostId: string
  label: string
}
const hostA: FakeHost = { hostId: "host-a", label: "Studio" }
const hostB: FakeHost = { hostId: "host-b", label: "Laptop" }
const hostC: FakeHost = { hostId: "host-c", label: "" }
const bookRef: { active: FakeHost | null; hosts: FakeHost[]; failReads: boolean } = {
  active: hostA,
  hosts: [hostA],
  failReads: false,
}
jest.mock("@/lib/companion/credential-book", () => ({
  companionCredentialBook: () => ({
    getActive: async () => {
      if (bookRef.failReads) throw new Error("secure storage locked")
      return bookRef.active
    },
    list: async () => {
      if (bookRef.failReads) throw new Error("secure storage locked")
      return bookRef.hosts
    },
  }),
}))

jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => "mobile" }))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: { settings: unknown }) => unknown) =>
    selector({ settings: { biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD } } }),
}))

const toastMock = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (m: string) => toastMock.success(m),
    error: (m: string) => toastMock.error(m),
  },
}))

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { SignOutButton } from "./sign-out-button"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  routerMock.replace.mockClear()
  verifyMock.mockReset()
  verifyMock.mockResolvedValue({ kind: "verified" })
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  bookRef.active = hostA
  bookRef.hosts = [hostA]
  bookRef.failReads = false
  toastMock.success.mockReset()
  toastMock.error.mockReset()
  setActiveRuntimeTargetContext("acct_a", "host-a")
})

afterEach(() => clearActiveRuntimeTargetContext())

async function renderLoaded(label = "Disconnect Studio") {
  const user = userEvent.setup()
  render(<SignOutButton />)
  const trigger = await screen.findByRole("button", { name: label })
  return { user, trigger }
}

async function openDialog(label = "Disconnect Studio") {
  const { user, trigger } = await renderLoaded(label)
  await user.click(trigger)
  const dialog = await screen.findByRole("alertdialog")
  return { user, dialog }
}

describe("<SignOutButton /> — what is offered", () => {
  it("names the Host on the button instead of claiming to sign out", async () => {
    await renderLoaded()
    expect(screen.getByTestId("me-sign-out")).toHaveTextContent("Disconnect Studio")
    expect(screen.queryByText(/sign out/i)).not.toBeInTheDocument()
  })

  it("offers no destructive disconnect when no Host is paired", async () => {
    bookRef.active = null
    bookRef.hosts = []
    render(<SignOutButton />)

    const button = await screen.findByRole("button", { name: "No desktop Host paired" })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(
      "This device isn't paired with a desktop Host, so there is nothing to disconnect. Your Cognia Cloud sign-in is managed under Cloud account."
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("explains a failed read of the paired Hosts and lets it be retried by hand", async () => {
    bookRef.failReads = true
    const user = userEvent.setup()
    render(<SignOutButton />)

    expect(
      await screen.findByText("Couldn't read the Hosts paired with this device: secure storage locked")
    ).toBeInTheDocument()
    bookRef.failReads = false
    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByRole("button", { name: "Disconnect Studio" })).toBeEnabled()
  })
})

describe("<SignOutButton /> — confirm dialog", () => {
  it("states the sole Host, what is cleared on this device and what is kept", async () => {
    const { dialog } = await openDialog()

    expect(within(dialog).getByText("Disconnect Studio?")).toBeInTheDocument()
    expect(
      within(dialog).getByText(
        "Studio is the only paired Host. This device returns to pairing afterwards."
      )
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText(
        "Studio's copies of chats and data on this device, its sync position, and everything still waiting to be sent to it."
      )
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText("Your Cognia Cloud sign-in and your model subscription.")
    ).toBeInTheDocument()
  })

  it("disconnects the sole Host and returns to pairing", async () => {
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Disconnected Studio."))
    expect(removeMock).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/pair")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("lets the person pick the Host that takes over and hands over to it", async () => {
    bookRef.hosts = [hostA, hostB, hostC]
    const { user, dialog } = await openDialog()

    const takeover = within(dialog).getByRole("radiogroup", { name: "Switch this device to" })
    expect(within(takeover).getByRole("radio", { name: "Laptop" })).toBeChecked()
    expect(
      within(dialog).getByText(
        "Your Cognia Cloud sign-in, your other Hosts and your model subscription."
      )
    ).toBeInTheDocument()
    // An unlabelled Host is offered under its id.
    await user.click(within(takeover).getByRole("radio", { name: "host-c" }))
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Disconnected Studio. Now using host-c.")
    )
    expect(removeMock).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
      fallbackHostId: "host-c",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/")
  })
})

describe("<SignOutButton /> — cancelling", () => {
  it("withdraws the attempt with nothing changed when cancelled before verification passes", async () => {
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    const { user, dialog } = await openDialog()

    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))
    expect(await within(dialog).findByRole("button", { name: "Confirming…" })).toBeDisabled()
    const cancel = within(dialog).getByRole("button", { name: "Cancel" })
    expect(cancel).toBeEnabled()
    await user.click(cancel)
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())

    await act(async () => {
      prompt.resolve({ kind: "verified" })
    })
    await waitFor(() => expect(screen.getByTestId("me-sign-out")).toBeEnabled())
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it("disables Cancel and Escape once the removal is submitted and closes only on its result", async () => {
    const removal = deferred<void>()
    removeMock.mockImplementationOnce(() => removal.promise)
    const { user, dialog } = await openDialog()

    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))
    expect(
      await within(dialog).findByRole("button", { name: "Disconnecting Studio…" })
    ).toBeDisabled()
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "This can't be stopped now. The dialog closes when Studio answers or the request times out."
    )
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled()
    await user.keyboard("{Escape}")
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(toastMock.success).not.toHaveBeenCalled()

    await act(async () => {
      removal.resolve()
    })
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Disconnected Studio."))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("submits a single removal for repeated confirms", async () => {
    const removal = deferred<void>()
    removeMock.mockImplementationOnce(() => removal.promise)
    const { user, dialog } = await openDialog()
    const confirm = within(dialog).getByRole("button", { name: "Disconnect" })

    await user.click(confirm)
    await user.click(confirm)
    await act(async () => {
      removal.resolve()
    })
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1))
    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(removeMock).toHaveBeenCalledTimes(1)
  })
})

describe("<SignOutButton /> — refusals and failures", () => {
  it("does not execute the old confirmation after A → B → A during the prompt", async () => {
    setActiveRuntimeTargetContext("acct_a", "host-a", 0)
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    const { user, dialog } = await openDialog()

    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    act(() => {
      setActiveRuntimeTargetContext("acct_a", "host-b", 0)
      setActiveRuntimeTargetContext("acct_a", "host-a", 0)
    })
    await act(async () => {
      prompt.resolve({ kind: "verified" })
    })

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "The account or Host changed while you were confirming. Nothing was disconnected."
      )
    )
    expect(removeMock).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("shows no success when the Host disappeared before the confirm", async () => {
    const { user, dialog } = await openDialog()
    bookRef.active = null
    bookRef.hosts = []
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "That Host is no longer paired with this device. Nothing was disconnected."
      )
    )
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: "lockout" } as VerifyOutcome, "Too many attempts. Try again later."],
    [
      { kind: "error", message: "sensor offline" } as VerifyOutcome,
      "Studio is still paired. Nothing was disconnected: sensor offline",
    ],
  ])("explains a refused prompt %j", async (verdict, message) => {
    verifyMock.mockResolvedValueOnce(verdict)
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(message))
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("closes quietly when the biometric prompt is cancelled", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "cancelled" })
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("reports 'now on B, A still paired' and retries only A", async () => {
    bookRef.hosts = [hostA, hostB]
    removeMock.mockImplementationOnce(async () => {
      bookRef.active = hostB
      setActiveRuntimeTargetContext("acct_a", "host-b")
      throw new Error("Request timed out")
    })
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This device now uses Laptop, but Studio is still paired: Request timed out"
    )
    expect(within(dialog).getByText("This device keeps using Laptop.")).toBeInTheDocument()
    expect(within(dialog).queryByRole("radiogroup")).not.toBeInTheDocument()
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeEnabled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
    // The main control behind the dialog does not drift to B either.
    expect(screen.getByTestId("me-sign-out")).toHaveTextContent("Disconnect Studio")

    await user.click(within(dialog).getByRole("button", { name: "Retry disconnecting Studio" }))
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("Disconnected Studio. Now using Laptop.")
    )
    expect(removeMock).toHaveBeenLastCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
    })
    expect(routerMock.replace).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("keeps an unchanged failure open with a retry and closes it on request", async () => {
    removeMock.mockRejectedValueOnce(new Error("offline"))
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Studio is still paired. Nothing was disconnected: offline"
    )
    expect(within(dialog).getByRole("button", { name: "Retry disconnecting Studio" })).toBeEnabled()
    await user.click(within(dialog).getByRole("button", { name: "Close" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it("reports a removal whose last local step failed without claiming success", async () => {
    removeMock.mockImplementationOnce(async () => {
      bookRef.active = null
      bookRef.hosts = []
      clearActiveRuntimeTargetContext()
      throw new Error("transport suspend failed")
    })
    const { user, dialog } = await openDialog()
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }))

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Studio was disconnected, but finishing up on this device failed: transport suspend failed"
      )
    )
    expect(toastMock.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })
})
