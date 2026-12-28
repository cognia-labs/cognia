import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"

jest.mock("@/lib/notifications/runtime", () => ({ notify: jest.fn().mockResolvedValue("id") }))
jest.mock("../inbox-relay/host-events", () => ({ onInboundMessageStored: jest.fn(() => () => {}) }))
jest.mock("@/stores/inbox/active-conversation-store", () => ({
  isViewingConversation: jest.fn(() => false),
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: jest.fn(() => ({ settings: { notificationPreferences: undefined } })),
  },
}))

import { notify } from "@/lib/notifications/runtime"
import { onInboundMessageStored, type StoredInboundMessage } from "../inbox-relay/host-events"
import { isViewingConversation } from "@/stores/inbox/active-conversation-store"
import { useSettingsStore } from "@/stores/settings"
import {
  installConnectorNotificationBridge,
  __uninstallConnectorNotificationBridge,
  buildConnectorNotification,
} from "./inbound-bridge"

const mockNotify = notify as jest.Mock
const mockSubscribe = onInboundMessageStored as jest.Mock
const STORED: StoredInboundMessage = { sessionId: "s 1", messageId: "row-1" }
const mockIsViewing = isViewingConversation as jest.Mock
const mockGetState = useSettingsStore.getState as jest.Mock
function setPrefs(prefs: { connectorFocusAware?: boolean } | undefined) {
  mockGetState.mockReturnValue({ settings: { notificationPreferences: prefs } })
}

function event(over: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "tg",
    selfId: "self",
    messageId: "m1",
    conversationRef: { platform: "telegram", adapterId: "tg" },
    conversationKey: "telegram:tg:1",
    sender: {
      id: "u1",
      platform: "telegram",
      adapterId: "tg",
      remoteUserId: "u1",
      displayName: "Alice",
    },
    channel: { id: "c1", name: "General", kind: "group" },
    segments: [],
    plainText: "hello there",
    mentions: { selfMentioned: false, users: [] },
    timestamp: 1,
    raw: {},
    ...over,
  } as NormalizedInboundEvent
}

function fireWith(ev: NormalizedInboundEvent) {
  installConnectorNotificationBridge()
  mockSubscribe.mock.calls.at(-1)![0](ev, STORED)
}

beforeEach(() => {
  jest.clearAllMocks()
  setPrefs(undefined)
  mockIsViewing.mockReturnValue(false)
  __uninstallConnectorNotificationBridge()
})

describe("buildConnectorNotification", () => {
  it("composes title from sender + channel and marks DMs directed", () => {
    const out = buildConnectorNotification(
      event({ channel: { id: "c", name: "DM", kind: "private" } }),
      STORED
    )
    expect(out.title).toBe("Alice · DM")
    expect(out.directed).toBe(true)
    expect(out.href).toBe("/inbox/c?key=telegram%3Atg%3A1&sessionId=s%201&messageId=row-1")
  })

  it("marks self-mentions directed and truncates long previews", () => {
    const long = "x".repeat(200)
    const out = buildConnectorNotification(
      event({ plainText: long, mentions: { selfMentioned: true, users: [] } }),
      STORED
    )
    expect(out.directed).toBe(true)
    expect(out.body.endsWith("…")).toBe(true)
    expect(out.body.length).toBeLessThanOrEqual(140)
  })
})

describe("installConnectorNotificationBridge", () => {
  it("notifies on a create message", () => {
    fireWith(event())
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "connector",
        title: "Alice · General",
        dedupeKey: "telegram:tg:1",
        groupKey: "telegram:tg:1",
      }),
      { personalContext: { hostOrigin: "typed-send" } }
    )
  })

  it("skips edit/delete/system events", () => {
    fireWith(event({ kind: "edit" }))
    fireWith(event({ kind: "system", systemKind: "read_indicator" }))
    expect(mockNotify).not.toHaveBeenCalled()
  })

  it("skips the bot's own echoes (sender === self)", () => {
    fireWith(
      event({ sender: { id: "self", platform: "telegram", adapterId: "tg", remoteUserId: "self" } })
    )
    expect(mockNotify).not.toHaveBeenCalled()
  })

  it("skips empty-text events", () => {
    fireWith(event({ plainText: "   " }))
    expect(mockNotify).not.toHaveBeenCalled()
  })

  it("suppresses OS (center+toast only) when viewing the conversation and focus-aware is on", () => {
    setPrefs({ connectorFocusAware: true })
    mockIsViewing.mockReturnValue(true)
    fireWith(event())
    expect(mockIsViewing).toHaveBeenCalledWith("telegram:tg:1", "s 1")
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ channels: ["center", "toast"] }),
      { personalContext: { hostOrigin: "typed-send" } }
    )
  })

  it("leaves channels to preferences when not viewing", () => {
    setPrefs({ connectorFocusAware: true })
    mockIsViewing.mockReturnValue(false)
    fireWith(event())
    expect(mockNotify.mock.calls[0][0].channels).toBeUndefined()
  })

  it("is idempotent — subscribes once", () => {
    installConnectorNotificationBridge()
    installConnectorNotificationBridge()
    expect(mockSubscribe).toHaveBeenCalledTimes(1)
  })
})
