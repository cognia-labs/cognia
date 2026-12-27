/** @jest-environment jsdom */

import "./provide-process-view"

import { loadProcessView } from "@/lib/plugin/persistent-processes/host-view"
import { PersistentProcessView } from "./persistent-process-view"

it("hands the Host's view to the plugin runtime", async () => {
  await expect(loadProcessView()).resolves.toEqual({ default: PersistentProcessView })
})
