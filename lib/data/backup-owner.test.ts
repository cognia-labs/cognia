/** @jest-environment jsdom */
import { activateAccountDatabase } from "@/lib/db/schema"
import { backupOwner } from "./backup-owner"

beforeEach(() => activateAccountDatabase("account_a"))

it("tells devices, accounts and runtime targets apart without naming any of them", () => {
  const here = backupOwner("device-one")
  expect(here).toMatch(/^[a-f0-9]{64}$/)
  const others = [backupOwner("device-two"), backupOwner()]
  activateAccountDatabase("account_a", "remote-host")
  others.push(backupOwner("device-one"))
  activateAccountDatabase("account_b")
  others.push(backupOwner("device-one"))
  expect(new Set([here, ...others]).size).toBe(5)
  activateAccountDatabase("account_a")
  expect(backupOwner("device-one")).toBe(here)
})
