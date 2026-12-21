/** @jest-environment jsdom */
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import type { NotificationRecord } from "@/types/notifications"

jest.mock("sonner", () => ({
  toast: {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    custom: jest.fn(),
    dismiss: jest.fn(),
  },
}))
jest.mock("./functional-toast/registry", () => ({
  resolveFunctionalToastFactory: jest.fn(() => null),
}))
jest.mock("./action-registry", () => ({
  dispatchNotificationCommand: jest.fn(async () => ({ ok: true })),
  notificationActionFailureMessageKey: jest.fn(() => "actionFailed"),
}))

import { toast } from "sonner"
import { resolveFunctionalToastFactory } from "./functional-toast/registry"
import { dispatchNotificationCommand } from "./action-registry"
import { dispatchToastAction, showBrowserToast } from "./toast-sink"

const mockToast = toast as unknown as Record<
  "info" | "success" | "warning" | "error" | "custom" | "dismiss",
  jest.Mock
>

function makeRecord(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: "n-1",
    source: "system",
    level: "info",
    title: "Notice",
    body: "Details",
    personalContext: explicitHostPersonalSinkContext("fixed-notice"),
    count: 1,
    directed: false,
    deliveredVia: ["center"],
    readState: "unseen",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(resolveFunctionalToastFactory as jest.Mock).mockReturnValue(null)
})

describe("showBrowserToast", () => {
  it("routes plain records to the level-appropriate sonner helper", () => {
    showBrowserToast(makeRecord({ level: "success", title: "Done" }))
    expect(mockToast.success).toHaveBeenCalledWith("Done", {
      description: "Details",
      action: undefined,
    })

    showBrowserToast(makeRecord({ level: "warning", title: "Warn" }))
    expect(mockToast.warning).toHaveBeenCalledWith("Warn", {
      description: "Details",
      action: undefined,
    })

    showBrowserToast(makeRecord({ level: "critical", title: "Boom" }))
    expect(mockToast.error).toHaveBeenCalledWith("Boom", {
      description: "Details",
      action: undefined,
    })
  })

  it("uses toast.custom when a functional toast factory claims the record", () => {
    ;(resolveFunctionalToastFactory as jest.Mock).mockReturnValue(() => ({}))
    showBrowserToast(makeRecord({ groupKey: "pet-scheduled-due" }))
    expect(mockToast.custom).toHaveBeenCalledTimes(1)
  })
})

describe("dispatchToastAction", () => {
  it("dispatches the command and stays silent when ok", async () => {
    ;(dispatchNotificationCommand as jest.Mock).mockResolvedValueOnce({ ok: true })
    await dispatchToastAction({ notificationId: "n-1", command: "test.cmd" })
    expect(mockToast.error).not.toHaveBeenCalled()
    expect(mockToast.info).not.toHaveBeenCalled()
  })
})
