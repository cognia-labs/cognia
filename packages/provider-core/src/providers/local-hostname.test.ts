import { isLocalEngineHostname, isPrivateOrLinkLocalHostname } from "./local-hostname"

describe("isLocalEngineHostname", () => {
  it.each([
    "localhost",
    "127.0.0.1",
    "[::1]",
    "0.0.0.0",
    "192.168.1.7",
    "10.0.0.2",
    "172.20.0.3",
    "gpu-box.local",
    "ollama",
    "100.101.102.103",
    "box.tail1234.ts.net",
    "host.docker.internal",
  ])("accepts %s", (host) => {
    expect(isLocalEngineHostname(host)).toBe(true)
  })

  it.each([
    "api.openai.com",
    "8.8.8.8",
    "example.com",
    "10.example.com",
    "2001:4860::1",
    "169.254.169.254",
    "[fd00:ec2::254]",
    "metadata.google.internal",
    "",
  ])("refuses %s", (host) => {
    expect(isLocalEngineHostname(host)).toBe(false)
  })
})

describe("isPrivateOrLinkLocalHostname", () => {
  it.each([
    "localhost",
    "engine.localhost",
    "printer.local",
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.4",
    "192.168.1.9",
    "169.254.1.1",
    "[::1]",
    "fd00::1",
    "fe80::1",
    "0.0.0.0",
  ])("classifies %s as private", (host) => {
    expect(isPrivateOrLinkLocalHostname(host)).toBe(true)
  })

  it.each([
    "api.openai.com",
    "172.32.0.1",
    "8.8.8.8",
    "localhost.example.com",
    "10.example.com",
    "192.168.example.com",
  ])("classifies %s as public", (host) => {
    expect(isPrivateOrLinkLocalHostname(host)).toBe(false)
  })
})
