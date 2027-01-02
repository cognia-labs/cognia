/** @jest-environment jsdom */
import { useState } from "react"
import { fireEvent, screen } from "@testing-library/react"

import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import type { OpenApiCredentialChanges } from "@/lib/external-services/openapi/credentials"
import { OpenApiSignInFields } from "./openapi-sign-in-fields"
import { renderPage } from "./test-support"

const { securitySchemes } = compileOpenApiDocument({
  openapi: "3.1.0",
  info: { title: "Keys", version: "1" },
  servers: [{ url: "https://api.test" }],
  components: {
    securitySchemes: {
      login: { type: "http", scheme: "basic", description: "Your account" },
      token: { type: "http", scheme: "bearer" },
      inQuery: { type: "apiKey", in: "query", name: "api_key" },
      inCookie: { type: "apiKey", in: "cookie", name: "sid" },
    },
  },
  paths: {},
})

const onChange = jest.fn<void, [OpenApiCredentialChanges]>()
function Harness() {
  const [changes, setChanges] = useState<OpenApiCredentialChanges>({})
  return (
    <OpenApiSignInFields
      schemes={securitySchemes}
      stored={{ login: { username: "jane" }, token: {} }}
      value={changes}
      onChange={(next) => {
        onChange(next)
        setChanges(next)
      }}
    />
  )
}

it("has the right fields for every way of signing in, and never shows a secret", () => {
  renderPage(<Harness />)
  expect(screen.getByText("Your account")).toBeInTheDocument()
  expect(screen.getByLabelText("User name")).toHaveValue("jane")
  const secrets = [
    screen.getByLabelText("Password"),
    screen.getByLabelText("Access token"),
    screen.getByLabelText("Key for “api_key” (query parameter)"),
    screen.getByLabelText("Key for “sid” (cookie)"),
  ]
  for (const field of secrets) {
    expect(field).toHaveAttribute("type", "password")
    expect(field).toHaveValue("")
  }
  expect(secrets[1]).toHaveAttribute("placeholder", "Saved. Type to replace it")
  expect(secrets[2]).not.toHaveAttribute("placeholder")
})

it("reports only what was changed", () => {
  renderPage(<Harness />)
  fireEvent.change(screen.getByLabelText("User name"), { target: { value: "june" } })
  expect(onChange).toHaveBeenLastCalledWith({ login: { username: "june", secret: "" } })
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } })
  fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "tok" } })
  expect(onChange).toHaveBeenLastCalledWith({
    login: { username: "june", secret: "pw" },
    token: { secret: "tok" },
  })
})
