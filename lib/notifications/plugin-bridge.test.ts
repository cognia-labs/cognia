const mockDispatchPluginAction = jest.fn((..._args: unknown[]) => false)
jest.mock("./runtime", () => ({ notify: jest.fn().mockResolvedValue("center-id") }))
jest.mock("./action-registry", () => ({ registerNotificationCommand: jest.fn(() => () => {}) }))
jest.mock("@/lib/plugin/api/notification-api", () => ({
  PLUGIN_NOTIFICATION_ACTION_COMMAND: "plugin.notification.action",
  dispatchPluginNotificationAction: (...args: unknown[]) => mockDispatchPluginAction(...args),
  setToastDispatcher: jest.fn(),
  setToastDismissDispatcher: jest.fn(),
}))

import { notify } from "./runtime"
import { registerNotificationCommand } from "./action-registry"
import { setToastDispatcher } from "@/lib/plugin/api/notification-api"
import { installPluginNotificationBridge, __resetPluginBridgeForTesting } from "./plugin-bridge"

const mockNotify = notify as jest.Mock
const mockRegister = registerNotificationCommand as jest.Mock
const mockSetDispatcher = setToastDispatcher as jest.Mock

type Dispatcher = (o: {
  id: string
  pluginId: string
  title: string
  message: string
  type: "info" | "success" | "warning" | "error"
  duration?: number
  action?: { label: string; onClick: () => void }
}) => void

function lastDispatcher(): Dispatcher {
  return mockSetDispatcher.mock.calls.at(-1)![0] as Dispatcher
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetPluginBridgeForTesting()
})

it("installs a dispatcher that routes plugin notifications to the center", () => {
  installPluginNotificationBridge()
  lastDispatcher()({
    id: "plugin-x:abc",
    pluginId: "plugin-x",
    title: "Hi",
    message: "Body",
    type: "warning",
    duration: 5000,
  })
  expect(mockNotify).toHaveBeenCalledWith(
    expect.objectContaining({
      source: "plugin",
      pluginId: "plugin-x",
      level: "warning",
      title: "Hi",
      body: "Body",
      dedupeKey: "plugin-x:abc",
      groupKey: "plugin-x",
    }),
    expect.objectContaining({ personalContext: expect.any(Object) })
  )
})

it("persists a static restart-safe action command and dispatches via pluginId on restart (N10)", () => {
  installPluginNotificationBridge()
  expect(mockRegister).toHaveBeenCalledWith("plugin.notification.action", expect.any(Function))
  const commandHandler = mockRegister.mock.calls[0][1] as (ctx: {
    notificationId: string
    command: string
    args?: Record<string, unknown>
  }) => void

  lastDispatcher()({
    id: "p:1",
    pluginId: "p",
    title: "T",
    message: "M",
    type: "info",
    actions: [
      { label: "Retry", action: "retry" },
      { label: "Ignore", action: "ignore" },
    ],
  } as Parameters<ReturnType<typeof lastDispatcher>>[0] & {
    actions: Array<{ label: string; action: string }>
  })

  const persistedActions = mockNotify.mock.calls[0][0].actions
  expect(persistedActions).toEqual([
    {
      id: "0",
      label: "Retry",
      command: "plugin.notification.action",
      args: { pluginId: "p", pluginNotificationId: "p:1", action: "retry", actionIndex: 0 },
    },
    {
      id: "1",
      label: "Ignore",
      command: "plugin.notification.action",
      args: { pluginId: "p", pluginNotificationId: "p:1", action: "ignore", actionIndex: 1 },
    },
  ])

  // Simulate post-restart execution from persisted args alone (no closure in memory)
  __resetPluginBridgeForTesting()
  mockDispatchPluginAction.mockReturnValueOnce(true)
  commandHandler({
    notificationId: "center-id",
    command: "plugin.notification.action",
    args: persistedActions[0].args,
  })
  expect(mockDispatchPluginAction).toHaveBeenCalledWith("p", "p:1", "retry")

  // When the plugin is unloaded/disabled and has no handler, throw so UI does not mark read
  mockDispatchPluginAction.mockReturnValueOnce(false)
  expect(() =>
    commandHandler({
      notificationId: "center-id",
      command: "plugin.notification.action",
      args: persistedActions[0].args,
    })
  ).toThrow(/no active notification action handler/)
})

it("is idempotent — installs the dispatcher only once", () => {
  installPluginNotificationBridge()
  installPluginNotificationBridge()
  expect(mockSetDispatcher).toHaveBeenCalledTimes(1)
})
