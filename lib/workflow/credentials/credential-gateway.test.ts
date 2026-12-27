const mockCall = jest.fn<Promise<unknown>, [string, Record<string, unknown>?]>()
const mockApproval = jest.fn<Promise<Record<string, unknown>>, [string, Record<string, unknown>]>()
const mockAuthority = jest.fn<"local" | "host", []>()
const mockStore = {
  saveHttpCredential: jest.fn<Promise<void>, [string, { value: string; origin: string }]>(),
  deleteHttpCredential: jest.fn<Promise<void>, [string]>(),
  listHttpCredentials: jest.fn<Promise<{ id: string; origin: string }[]>, [readonly string[]]>(),
}

jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: [string, Record<string, unknown>?]) => mockCall(...args) },
}))
jest.mock("@/lib/tauri/interactive-approval", () => ({
  withInteractiveApproval: (...args: [string, Record<string, unknown>]) => mockApproval(...args),
}))
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => mockAuthority(),
}))
jest.mock("@/lib/credentials/http-credential-store", () => ({
  saveHttpCredential: (...args: [string, { value: string; origin: string }]) =>
    mockStore.saveHttpCredential(...args),
  deleteHttpCredential: (id: string) => mockStore.deleteHttpCredential(id),
  listHttpCredentials: (ids: readonly string[]) => mockStore.listHttpCredentials(ids),
}))

import {
  onWorkflowCredentialChange,
  removeWorkflowCredential,
  storeWorkflowCredential,
  workflowCredentialStatus,
} from "./credential-gateway"

const ID = "wfcred_0123456789abcdefghijk"
const KEY = { value: "sk-1", origin: "https://api.example.com" }

beforeEach(() => {
  jest.resetAllMocks()
  mockApproval.mockImplementation(async (_command, args) => ({ ...args, adminLease: "lease" }))
  mockCall.mockResolvedValue(null)
})

describe("on the machine that runs the workflow", () => {
  beforeEach(() => mockAuthority.mockReturnValue("local"))

  it("uses its own secret store and calls no Host", async () => {
    mockStore.listHttpCredentials.mockResolvedValue([{ id: ID, origin: KEY.origin }])
    await storeWorkflowCredential(ID, KEY)
    await expect(workflowCredentialStatus([ID])).resolves.toEqual([{ id: ID, origin: KEY.origin }])
    await removeWorkflowCredential(ID)
    expect(mockStore.saveHttpCredential).toHaveBeenCalledWith(ID, KEY)
    expect(mockStore.deleteHttpCredential).toHaveBeenCalledWith(ID)
    expect(mockCall).not.toHaveBeenCalled()
    expect(mockApproval).not.toHaveBeenCalled()
  })
})

describe("on a client paired to a Host", () => {
  beforeEach(() => mockAuthority.mockReturnValue("host"))

  it("stores and removes the key on the Host, each with its own approval", async () => {
    await storeWorkflowCredential(ID, KEY)
    await removeWorkflowCredential(ID)
    expect(mockCall.mock.calls).toEqual([
      ["workflow_credential_set", { id: ID, ...KEY, adminLease: "lease" }],
      ["workflow_credential_delete", { id: ID, adminLease: "lease" }],
    ])
    expect(mockStore.saveHttpCredential).not.toHaveBeenCalled()
    expect(mockStore.deleteHttpCredential).not.toHaveBeenCalled()
  })

  it("asks the Host which keys exist without an approval", async () => {
    mockCall.mockResolvedValue({ credentials: [{ id: ID, origin: KEY.origin }] })
    await expect(workflowCredentialStatus([ID])).resolves.toEqual([{ id: ID, origin: KEY.origin }])
    expect(mockCall).toHaveBeenCalledWith("workflow_credential_status", { ids: [ID] })
    expect(mockApproval).not.toHaveBeenCalled()
  })

  it("sends no key while the Host waits for a person", async () => {
    const changed = jest.fn()
    const stop = onWorkflowCredentialChange(changed)
    mockApproval.mockRejectedValue(new Error("REMOTE_CONSENT_REQUIRED (code AB12)"))
    await expect(storeWorkflowCredential(ID, KEY)).rejects.toThrow("REMOTE_CONSENT_REQUIRED")
    expect(mockCall).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    stop()
  })
})

it("asks nobody about an empty list", async () => {
  mockAuthority.mockReturnValue("host")
  await expect(workflowCredentialStatus([])).resolves.toEqual([])
  expect(mockCall).not.toHaveBeenCalled()
})

it("tells listeners about a change until they leave", async () => {
  mockAuthority.mockReturnValue("local")
  const changed = jest.fn()
  const stop = onWorkflowCredentialChange(changed)
  await storeWorkflowCredential(ID, KEY)
  await removeWorkflowCredential(ID)
  expect(changed).toHaveBeenCalledTimes(2)
  stop()
  await removeWorkflowCredential(ID)
  expect(changed).toHaveBeenCalledTimes(2)
})
