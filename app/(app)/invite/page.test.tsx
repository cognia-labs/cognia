/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string) => key
    t.has = () => true
    return t
  },
}))
const replace = jest.fn()
let search = ""
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(search),
}))

let mockInApp = { tauri: false, capacitor: false }
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockInApp.tauri,
  isCapacitor: () => mockInApp.capacitor,
}))

import { PENDING_INVITATION_KEY, readPendingInvitation } from "@/lib/identity/pending-invitation"

import InvitePage from "./page"

const TOKEN = "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg"

beforeEach(() => {
  sessionStorage.clear()
  replace.mockClear()
  mockInApp = { tauri: false, capacitor: false }
})

describe("/invite", () => {
  it("claims the whole content slot rather than shrinking to its card", async () => {
    // The shell hands routes a flex-ROW slot. Without `flex-1`/`w-full` this
    // "full screen, centred" landing page shrank to its own `max-w-sm`
    // content and sat against the left edge, 336px of a 1440px window, and
    // `min-h-dvh` overflowed the slot by the chrome above it.
    render(<InvitePage />)
    const main = await screen.findByTestId("invite-page")
    expect(main).toHaveClass("w-full", "flex-1", "min-h-full")
    expect(main).not.toHaveClass("min-h-dvh")
  })

  it("keeps the token for the gate and sends the person to the root", async () => {
    search = `?token=${TOKEN}`
    render(<InvitePage />)
    await waitFor(() =>
      expect(screen.getByTestId("invite-page")).toHaveAttribute("data-state", "kept")
    )
    expect(readPendingInvitation()?.token).toBe(TOKEN)
    fireEvent.click(screen.getByTestId("invite-continue"))
    expect(replace).toHaveBeenCalledWith("/")
  })

  it("says when the link carries no token", async () => {
    search = "?token=nope"
    render(<InvitePage />)
    expect(await screen.findByRole("alert")).toHaveTextContent("invalid")
    expect(sessionStorage.getItem(PENDING_INVITATION_KEY)).toBeNull()
  })

  /** F41: a phone app cannot claim every deployment's web origin. */
  it("offers to hand a kept token to the installed app from a browser", async () => {
    search = `?token=${TOKEN}`
    render(<InvitePage />)
    expect(await screen.findByTestId("invite-open-in-app")).toHaveAttribute(
      "href",
      `cognia://invite?token=${TOKEN}`
    )
    expect(screen.getByText("openInAppHint")).toBeInTheDocument()
  })

  it.each([
    ["the desktop app", { tauri: true, capacitor: false }],
    ["the phone app", { tauri: false, capacitor: true }],
  ])("offers no hand-off inside %s, where this page is already the app", async (_label, where) => {
    mockInApp = where
    search = `?token=${TOKEN}`
    render(<InvitePage />)
    await waitFor(() =>
      expect(screen.getByTestId("invite-page")).toHaveAttribute("data-state", "kept")
    )
    expect(screen.queryByTestId("invite-open-in-app")).not.toBeInTheDocument()
  })

  it("offers no hand-off for a link without a valid token", async () => {
    search = "?token=nope"
    render(<InvitePage />)
    await screen.findByRole("alert")
    expect(screen.queryByTestId("invite-open-in-app")).not.toBeInTheDocument()
  })
})
