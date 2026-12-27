/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

const mockRemove = jest.fn<Promise<void>, [string]>()
const mockStatus = jest.fn<Promise<{ id: string; origin: string }[]>, [string[]]>()
jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  removeWorkflowCredential: (id: string) => mockRemove(id),
  workflowCredentialStatus: (ids: string[]) => mockStatus(ids),
  onWorkflowCredentialChange: () => () => {},
}))

import { WorkflowCredentialsList } from "./workflow-credentials-list"

const SAVED = "wfcred_aaaaaaaaaaaaaaaaaaaaa"
const MISSING = "wfcred_bbbbbbbbbbbbbbbbbbbbb"
const FOREIGN = "keyring:cognia-provider-secrets:main"
const value = {
  [FOREIGN]: { id: FOREIGN, name: "OpenAI", kind: undefined },
  [SAVED]: { id: SAVED, name: "a.example", kind: "http" },
  [MISSING]: { id: MISSING, name: "b.example", kind: "http-basic" },
}

describe("WorkflowCredentialsList", () => {
  beforeEach(() => {
    mockRemove.mockReset().mockResolvedValue(undefined)
    mockStatus.mockReset().mockResolvedValue([{ id: SAVED, origin: "https://a.example" }])
  })

  async function show(onChange = jest.fn(), shown: typeof value | object = value) {
    await act(async () => {
      render(
        <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
          <WorkflowCredentialsList value={shown as typeof value} onChange={onChange} />
        </NextIntlClientProvider>
      )
    })
    return onChange
  }

  const confirm = async () => {
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete key" })
      )
    })
  }

  it("says that there are none", async () => {
    await show(jest.fn(), {})
    expect(screen.getByText("No keys yet.")).toBeInTheDocument()
  })

  it("lists each with its site, and offers no field to edit", async () => {
    await show()
    const rows = screen.getAllByTestId("wf-step-key")
    expect(rows[0]).toHaveTextContent("a.exampleOnly sent to https://a.example.")
    expect(rows[1]).toHaveTextContent("Not saved on the machine that runs this workflow.")
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("only lets the user remove a reference no workflow can read", async () => {
    const onChange = await show()
    expect(mockStatus).toHaveBeenCalledWith([SAVED, MISSING])
    expect(screen.getByTestId("wf-foreign-ref")).toHaveTextContent(
      `OpenAIWorkflows cannot read ${FOREIGN}.`
    )
    fireEvent.click(screen.getByRole("button", { name: "Remove the reference to OpenAI" }))
    expect(onChange).toHaveBeenCalledWith({ [SAVED]: value[SAVED], [MISSING]: value[MISSING] })
    expect(mockRemove).not.toHaveBeenCalled()
  })

  it("deletes a key only after a confirmation, then drops the reference", async () => {
    const onChange = await show()
    fireEvent.click(screen.getByRole("button", { name: "Delete the key for a.example" }))
    expect(mockRemove).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toHaveTextContent("published version")
    await confirm()
    expect(mockRemove).toHaveBeenCalledWith(SAVED)
    expect(onChange).toHaveBeenCalledWith({ [FOREIGN]: value[FOREIGN], [MISSING]: value[MISSING] })
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("keeps the reference while the Host waits for a person", async () => {
    mockRemove.mockRejectedValue(new HostConsentRequiredError("wait", "AB12"))
    const onChange = await show()
    fireEvent.click(screen.getByRole("button", { name: "Delete the key for a.example" }))
    await confirm()
    expect(screen.getByRole("alert")).toHaveTextContent("AB12")
    expect(onChange).not.toHaveBeenCalled()
  })
})
