const mockChannel = jest.fn((binding: unknown) => ({ binding }))
jest.mock("@/lib/terminal/ssh-workspace-git", () => ({
  createSshWorkspaceGit: (binding: unknown) => mockChannel(binding),
}))
const mockHost = jest.fn((_channel: unknown, _options: unknown) => ({ host: true }))
jest.mock("@/lib/scm/remote/remote-git-host", () => ({
  createRemoteGitScmHost: (channel: unknown, options: unknown) => mockHost(channel, options),
}))
jest.mock("@/lib/scm/remote/remote-source-control", () => ({
  createRemoteSourceControlService: (channel: unknown, host: unknown) => ({ channel, host }),
}))
jest.mock("@/lib/device/device-identity", () => ({ getDeviceId: async () => "desktop-id" }))

import { createSshScm } from "./ssh-scm"

it("reads and lands over one channel, captures nothing and signs as this desktop", async () => {
  const binding = { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" } as const
  const { channel, host, service } = createSshScm(binding)
  expect(channel).toEqual({ binding })
  expect(service).toEqual({ channel, host })
  const options = mockHost.mock.calls[0][1] as {
    workspace: (id: string) => unknown
    isSensitivePath: (path: string) => boolean
    ownerId: () => Promise<string | null>
  }
  expect(options.workspace("any")).toBeNull()
  expect(options.isSensitivePath(".env")).toBe(true)
  await expect(options.ownerId()).resolves.toBe("desktop-id")
})
