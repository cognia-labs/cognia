import { fireEvent, render, screen } from "@testing-library/react"
import type { PropsWithChildren, ReactNode } from "react"
import type { BedrockConnectionSettings } from "@cognia/provider-types"

import { BedrockSettingsFields } from "./bedrock-settings-fields"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (value: string) => void
    children: ReactNode
  }) => (
    <div>
      <button type="button" onClick={() => onValueChange(value === "api-key" ? "iam" : value)}>
        change-auth-mode
      </button>
      {children}
    </div>
  ),
  SelectContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
  SelectItem: ({ children }: PropsWithChildren) => <div>{children}</div>,
  SelectTrigger: ({ children }: PropsWithChildren) => <div>{children}</div>,
  SelectValue: () => null,
}))

function commit(label: string, value: string) {
  const input = screen.getByLabelText(label)
  fireEvent.change(input, { target: { value } })
  fireEvent.blur(input)
}

describe("BedrockSettingsFields", () => {
  it("shows mode-specific API-key fields and reports missing region", () => {
    render(
      <BedrockSettingsFields
        value={{ authMode: "api-key", apiKey: "bedrock-key", region: "" }}
        onChange={jest.fn()}
      />
    )

    expect(screen.getByLabelText("configTab.bedrockApiKey")).toHaveAttribute("type", "password")
    expect(screen.getByText("configTab.bedrockRegionRequired")).toBeInTheDocument()
    expect(screen.queryByLabelText("configTab.bedrockAccessKeyId")).not.toBeInTheDocument()
  })

  it("switching the auth mode reports only the mode, so no credential is touched", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields
        value={{ authMode: "api-key", region: "us-east-1", apiKey: "secret" }}
        onChange={onChange}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "change-auth-mode" }))
    expect(onChange).toHaveBeenCalledWith({ authMode: "iam" })
  })

  it("updates IAM fields without exposing the secret as plain text", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields value={{ authMode: "iam", region: "us-east-1" }} onChange={onChange} />
    )

    commit("configTab.bedrockAccessKeyId", "AKIAEXAMPLE")
    expect(onChange).toHaveBeenLastCalledWith({ accessKeyId: "AKIAEXAMPLE" })
    expect(screen.getByLabelText("configTab.bedrockSecretAccessKey")).toHaveAttribute(
      "type",
      "password"
    )
  })

  it("renders default-chain fields and updates optional profile/role/session values", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields
        value={{ authMode: "default-chain", region: "us-east-1" }}
        onChange={onChange}
      />
    )

    expect(screen.getByLabelText("configTab.bedrockProfile")).toBeInTheDocument()
    commit("configTab.bedrockProfile", "prod")
    expect(onChange).toHaveBeenLastCalledWith({ profile: "prod" })
    commit("configTab.bedrockRoleArn", "arn:aws:iam::123:role/X")
    expect(onChange).toHaveBeenLastCalledWith({ roleArn: "arn:aws:iam::123:role/X" })
    commit("configTab.bedrockRoleSessionName", "session")
    expect(onChange).toHaveBeenLastCalledWith({ roleSessionName: "session" })
  })

  it("updates region, base URL and API key fields in api-key mode", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields
        value={{ authMode: "api-key", region: "us-east-1", apiKey: "secret" }}
        onChange={onChange}
      />
    )

    commit("configTab.bedrockRegion", "us-west-2")
    expect(onChange).toHaveBeenLastCalledWith({ region: "us-west-2" })
    commit("configTab.bedrockBaseURL", "https://bedrock.example.com")
    expect(onChange).toHaveBeenLastCalledWith({ baseURL: "https://bedrock.example.com" })
    commit("configTab.bedrockApiKey", "new-secret")
    expect(onChange).toHaveBeenLastCalledWith({ apiKey: "new-secret" })
  })

  it("shows the API key required message when the key is missing", () => {
    render(
      <BedrockSettingsFields
        value={{ authMode: "api-key", region: "us-east-1", apiKey: "" }}
        onChange={jest.fn()}
      />
    )
    expect(screen.getByText("configTab.bedrockApiKeyRequired")).toBeInTheDocument()
  })

  it("updates IAM secret and session token fields", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields value={{ authMode: "iam", region: "us-east-1" }} onChange={onChange} />
    )

    commit("configTab.bedrockSecretAccessKey", "secret")
    expect(onChange).toHaveBeenLastCalledWith({ secretAccessKey: "secret" })
    commit("configTab.bedrockSessionToken", "token")
    expect(onChange).toHaveBeenLastCalledWith({ sessionToken: "token" })
  })

  it("handles undefined region and apiKey values", () => {
    const onChange = jest.fn()
    render(
      <BedrockSettingsFields
        value={{ authMode: "api-key" } as unknown as BedrockConnectionSettings}
        onChange={onChange}
      />
    )
    commit("configTab.bedrockRegion", "eu-west-1")
    expect(onChange).toHaveBeenLastCalledWith({ region: "eu-west-1" })
  })
})
