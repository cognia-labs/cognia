/**
 * @jest-environment jsdom
 */
import { purgeAccountStorageLifecycles } from "@/lib/accounts/account-storage-registry"
import {
  dropResetRecord,
  readResetRecord,
  writeResetRecord,
  type ResetRecord,
} from "./reset-journal"

const record = (over: Partial<ResetRecord> = {}): ResetRecord => ({
  databaseName: "db-a",
  localAccountId: "acct",
  interrupted: false,
  steps: ["providerSecrets"],
  mcp: { secretRefs: ["mcp/s/env/KEY"], oauthKeys: [] },
  workflowKeys: ["wfcred_aaaaaaaaaaaaaaaaaaaaa"],
  ...over,
})

beforeEach(() => localStorage.clear())

it("survives a reload, one record per account and database", () => {
  writeResetRecord(record())
  writeResetRecord(record({ databaseName: "db-b", interrupted: true, steps: [], mcp: null }))
  expect(readResetRecord(record())).toEqual(record())
  expect(readResetRecord(record({ databaseName: "db-b" }))).toEqual(
    record({ databaseName: "db-b", interrupted: true, steps: [], mcp: null })
  )
  expect(readResetRecord(record({ localAccountId: "other" }))).toBeNull()
  dropResetRecord(record())
  expect(readResetRecord(record())).toBeNull()
})

it("drops itself once nothing is owed", () => {
  writeResetRecord(record())
  writeResetRecord(record({ steps: [] }))
  expect(localStorage).toHaveLength(0)
})

it("ignores unknown steps and unreadable records", () => {
  const key = "cognia-reset-pending:acct:db-a"
  localStorage.setItem(key, JSON.stringify({ steps: ["providerSecrets", "nope"], mcp: 1 }))
  expect(readResetRecord(record())).toEqual(record({ mcp: null, workflowKeys: null }))
  for (const raw of ["{", "null", "{}"]) {
    localStorage.setItem(key, raw)
    expect(readResetRecord(record())).toBeNull()
  }
})

it("keeps the record for the page when localStorage is denied", () => {
  const denied = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("denied")
  })
  try {
    writeResetRecord(record())
    expect(readResetRecord(record())).toEqual(record())
    dropResetRecord(record())
    expect(readResetRecord(record())).toBeNull()
  } finally {
    denied.mockRestore()
  }
})

it("goes with its account", () => {
  writeResetRecord(record())
  writeResetRecord(record({ localAccountId: "other" }))
  purgeAccountStorageLifecycles("acct")
  expect(readResetRecord(record())).toBeNull()
  expect(readResetRecord(record({ localAccountId: "other" }))).not.toBeNull()
})
