// Renderer parity suites exercise the same code as AI SDK turns. Keep the
// fixture free of the dispatch runtime and its Node-only provider loaders.
// The permission gate alone reaches Node hook execution. Renderer-only suites
// must still be able to assert that it was never loaded.
export async function loadParityPermissionGate() {
  return (await import("../src/policy/permission/ai-sdk-gate.ts")).createToolPermissionGate
}
export { sanitizeModelToolName } from "../src/policy/tool-catalog/model-names.ts"
export { builtinToModelOutput } from "../src/tools/adapters/ai-sdk-output.ts"
export { passesToolLists } from "../src/tools/adapters/allow-list.ts"
export { createEventAdapter } from "../src/runtimes/ai-sdk/events.ts"
