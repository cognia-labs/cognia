import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import { parkedRequest, rememberParkedRequest } from "./parked-requests"

const request = (requestId: string): PermissionRequestEvent => ({
  type: "permission_request",
  sessionId: "s",
  requestId,
  toolUseID: requestId,
  toolName: "Bash",
  input: { command: "npm test" },
})

it("holds a request for as long as it waits", () => {
  const first = request("r1")
  const forget = rememberParkedRequest("i", first)
  expect(parkedRequest("i")).toBe(first)
  forget()
  expect(parkedRequest("i")).toBeUndefined()
})

it("does not drop the one that took its place", () => {
  const forget = rememberParkedRequest("i", request("r1"))
  const next = request("r2")
  const forgetNext = rememberParkedRequest("i", next)
  forget()
  expect(parkedRequest("i")).toBe(next)
  forgetNext()
})
