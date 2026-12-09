/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => jest.requireActual("./test-intl").echoTranslations(),
}))
jest.mock("@/hooks/account-sync/use-account-sync-poller", () => ({
  useAccountSyncPoller: jest.fn(),
}))
jest.mock("@/hooks/account-sync/use-account-sync-engine", () => ({
  useAccountSyncEngine: jest.fn(),
}))
jest.mock("./approve-device-dialog", () => ({
  ApproveDeviceDialog: () => <div data-testid="stub-approve-dialog" />,
}))
jest.mock("./join-choice-dialog", () => ({
  JoinChoiceDialog: () => <div data-testid="stub-join-dialog" />,
}))

import { render, screen } from "@testing-library/react"

import { useAccountSyncEngine } from "@/hooks/account-sync/use-account-sync-engine"
import { useAccountSyncPoller } from "@/hooks/account-sync/use-account-sync-poller"
import { OPEN_APPROVAL_COMMAND } from "@/lib/account-sync/approval-notifications"
import { hasNotificationCommand } from "@/lib/notifications/action-registry"

import { AccountSyncRuntime } from "./account-sync-runtime"

describe("AccountSyncRuntime", () => {
  it("mounts the poller, engine, notification command, and dialogs", () => {
    const { unmount } = render(<AccountSyncRuntime />)
    expect(screen.getByTestId("stub-approve-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("stub-join-dialog")).toBeInTheDocument()
    expect(useAccountSyncPoller).toHaveBeenCalled()
    expect(useAccountSyncEngine).toHaveBeenCalled()
    expect(hasNotificationCommand(OPEN_APPROVAL_COMMAND)).toBe(true)
    unmount()
    expect(hasNotificationCommand(OPEN_APPROVAL_COMMAND)).toBe(false)
  })
})
