/** @jest-environment jsdom */
import {
  notifyWebHostBindingsFailed,
  notifyWebHostBindingsReady,
  registerWebHostBindingOwner,
  restartWebHostBindings,
} from "./web-host-binding-lifecycle"

it("coalesces restart requests until the provider reports bindings ready", async () => {
  const changed = jest.fn()
  const unregister = registerWebHostBindingOwner()
  window.addEventListener("cognia:companion-config-changed", changed)
  try {
    const first = restartWebHostBindings()
    const second = restartWebHostBindings()
    expect(second).toBe(first)
    expect(changed).toHaveBeenCalledTimes(1)
    notifyWebHostBindingsReady()
    await expect(first).resolves.toBeUndefined()
  } finally {
    unregister()
    window.removeEventListener("cognia:companion-config-changed", changed)
  }
})

it("rejects the pending target transition when binding fails", async () => {
  const unregister = registerWebHostBindingOwner()
  const restarting = restartWebHostBindings()
  notifyWebHostBindingsFailed(new Error("manifest incompatible"))
  await expect(restarting).rejects.toThrow("manifest incompatible")
  unregister()
})

it("fails immediately when no Web provider owns Host bindings", async () => {
  await expect(restartWebHostBindings()).rejects.toThrow("not mounted")
})

it("rejects a pending restart on owner unmount and rejects later unmounted calls", async () => {
  const unregister = registerWebHostBindingOwner()
  const restarting = restartWebHostBindings()

  unregister()

  await expect(restarting).rejects.toThrow("not mounted")
  await expect(restartWebHostBindings()).rejects.toThrow("not mounted")
})

it("ignores a stale unregister callback after a newer owner mounts", async () => {
  const unregisterOld = registerWebHostBindingOwner()
  const unregisterNew = registerWebHostBindingOwner()

  unregisterOld()
  const restarting = restartWebHostBindings()
  notifyWebHostBindingsReady()

  await expect(restarting).resolves.toBeUndefined()
  unregisterNew()
})

it("rejects with a timeout instead of deadlocking when the provider never settles", async () => {
  const unregister = registerWebHostBindingOwner()
  try {
    await expect(restartWebHostBindings({ timeoutMs: 15 })).rejects.toThrow(
      "Web Host binding restart timed out after 15 ms."
    )
    const retry = restartWebHostBindings()
    notifyWebHostBindingsReady()
    await expect(retry).resolves.toBeUndefined()
  } finally {
    unregister()
  }
})
