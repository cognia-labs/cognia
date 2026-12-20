/**
 * @jest-environment node
 */

import {
  REDACTED_HOST,
  REDACTED_MAC,
  REDACTED_USER,
  redactDiagnosticsText,
  redactHomePaths,
  redactHostnameOccurrences,
  redactIpAddress,
  redactMacAddresses,
} from "./redact-diagnostics"

describe("redact-diagnostics (S9)", () => {
  it("redacts macOS, Linux, Windows, file://, and spaces-in-username home paths", () => {
    expect(redactHomePaths("Data dir: /Users/alice/Library/Application Support/Cognia")).toBe(
      "Data dir: ~/Library/Application Support/Cognia"
    )
    expect(redactHomePaths("URI: file:///Users/John Doe/Library/Cognia")).toBe(
      "URI: file://~/Library/Cognia"
    )
    expect(redactHomePaths("Path: /home/bob/.config/cognia")).toBe("Path: ~/.config/cognia")
    expect(redactHomePaths("C:\\Users\\charlie\\AppData\\Roaming\\Cognia")).toBe(
      `C:\\Users\\${REDACTED_USER}\\AppData\\Roaming\\Cognia`
    )
  })

  it("redacts both long and short hostname forms without touching tiny names", () => {
    expect(
      redactHostnameOccurrences("Host: Alice-MBP.local (short Alice-MBP)", "Alice-MBP.local")
    ).toBe(`Host: ${REDACTED_HOST} (short ${REDACTED_HOST})`)
    expect(redactHostnameOccurrences("Host: ab", "ab")).toBe("Host: ab")
  })

  it("masks public, RFC1918 private IPv4, IPv6, and MAC addresses", () => {
    expect(redactIpAddress("203.0.113.42")).toBe("203.0.xxx.xxx")
    expect(redactIpAddress("172.217.16.14")).toBe("172.217.xxx.xxx")
    expect(redactIpAddress("192.168.1.55")).toBe("192.168.x.x")
    expect(redactIpAddress("172.16.4.9")).toBe("172.16.x.x")
    expect(redactIpAddress("2001:db8:85a3::8a2e:370:7334")).toBe("2001:db8::xxxx")
    expect(redactMacAddresses("MAC: aa:bb:cc:dd:ee:ff")).toBe(`MAC: ${REDACTED_MAC}`)
  })

  it("applies full pipeline including @cognia/redact secret scrubbing", () => {
    const raw = [
      "Hostname: Alice-MacBook.local",
      "Data dir: /Users/alice/Library/Application Support/com.cognia.app",
      "User: alice",
      "MAC: 00:11:22:33:44:55",
      "Email: alice@example.com",
    ].join("\n")
    const scrubbed = redactDiagnosticsText(raw, {
      hostname: "Alice-MacBook.local",
      username: "alice",
    })
    expect(scrubbed).not.toContain("Alice-MacBook")
    expect(scrubbed).not.toContain("/Users/alice")
    expect(scrubbed).not.toContain("00:11:22:33:44:55")
    expect(scrubbed).not.toContain("alice@example.com")
    expect(scrubbed).toContain(REDACTED_HOST)
    expect(scrubbed).toContain("~/Library/Application Support/com.cognia.app")
    expect(scrubbed).toContain(REDACTED_MAC)
  })
})
