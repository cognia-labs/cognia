/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import { EncryptionOptions } from "./encryption-options"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

describe("<EncryptionOptions />", () => {
  it("disables the plaintext radio option and renders the reason when plaintextDisabled is set (F8)", () => {
    render(
      <EncryptionOptions
        mode="auto-key"
        onModeChange={jest.fn()}
        passphrase=""
        onPassphraseChange={jest.fn()}
        plaintextDisabled
        plaintextDisabledReason="Backups with API keys must be encrypted."
      />
    )
    const plaintextRadio = screen.getByRole("radio", {
      name: /backup\.encryption\.plaintext\.title/i,
    })
    expect(plaintextRadio).toBeDisabled()
    expect(screen.getByText("Backups with API keys must be encrypted.")).toBeInTheDocument()
  })
})
