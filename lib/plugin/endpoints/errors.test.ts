import { PluginGatewayError } from "@/lib/plugin/core/transport"

import { endpointError } from "./errors"

it("carries the code that a plugin looks at, and names the call", () => {
  const error = endpointError("demo", "endpoint:run", "TIMEOUT", "the program took too long")
  expect(error).toBeInstanceOf(PluginGatewayError)
  expect(error).toMatchObject({
    code: "TIMEOUT",
    message: "the program took too long",
    api: "endpoint:run",
    pluginId: "demo",
  })
  expect(error.requestId).toBeTruthy()
})
