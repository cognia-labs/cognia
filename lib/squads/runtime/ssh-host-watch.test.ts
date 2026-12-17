const mockStop = jest.fn()
const mockStartWatch = jest.fn((..._args: unknown[]) => mockStop)
jest.mock("@/lib/squads/squad/ssh-squad-resume", () => ({
  startSshSquadHostWatch: (...args: unknown[]) => mockStartWatch(...args),
}))
const mockOnRemoteTrustChange = jest.fn()
jest.mock("@/lib/workspace/remote-trust", () => ({
  onRemoteTrustChange: (...args: unknown[]) => mockOnRemoteTrustChange(...args),
}))
jest.mock("@/lib/platform/capabilities", () => ({
  detectHostProfile: () => "desktop",
}))

import { start } from "./ssh-host-watch"

describe("ssh-squad-host-watch runtime", () => {
  it("starts the host watch with this desktop's profile and folder trust changes, and stops it", async () => {
    const log = jest.fn()
    const teardown = await start({ log })
    expect(mockStartWatch).toHaveBeenCalledTimes(1)
    const options = mockStartWatch.mock.calls[0]![0] as {
      hostProfile: string
      log: unknown
      onTrustChange: (listener: () => void) => () => void
    }
    expect(options.hostProfile).toBe("desktop")
    expect(options.log).toBe(log)
    const listener = () => undefined
    options.onTrustChange(listener)
    expect(mockOnRemoteTrustChange).toHaveBeenCalledWith(listener)
    teardown()
    expect(mockStop).toHaveBeenCalledTimes(1)
  })
})
